import crypto from 'crypto'
import { Request, Response } from 'express'
import { Types } from 'mongoose'

import Book from '../models/Books.js'
import GroupProgress from '../models/groupProgress.js'
import Community from '../models/community.js'
import {
  ceilingFor,
  refusePayment,
} from '../services/billing/gates.js'
import { lockedGroupsAcross } from '../services/billing/lockout.js'
import CommunityMember, {
  can,
  canDeleteGroup,
  type CommunityRole,
} from '../models/communityMember.js'
import GroupMessage from '../models/groupMessage.js'
import ReadingGroup, {
  MAX_BOOKS,
  MAX_MEMBERS,
  MAX_MEMBER_GROUPS,
} from '../models/readingGroup.js'
import User from '../models/User.js'
import { audit } from '../services/audit.js'
import { recordActivity } from './community.controller.js'

/**
 * Reading groups.
 *
 * Any user can create one. There is no privileged role and no invite from us --
 * a reader makes a group, shares its code, and whoever accepts is in.
 *
 * The rules the endpoints enforce, in one place because they are the feature:
 *
 *   Joining is an act.       Nobody can be added by someone else. The only way
 *                            in is to present a code yourself, which is what
 *                            makes "joining is consent" mean anything.
 *   Visibility is reversible. A member can hide their pages without leaving.
 *   Leaving takes it with you. Positions are deleted, not orphaned.
 *   The group holds the book. Members read the group's entry, so removing the
 *                            book removes the access.
 *
 * On query cost: every read here is bounded and indexed. A group is capped at
 * 50 members and 25 books, member lists come from one indexed lookup, and the
 * group screen reads all positions in a single query rather than one per
 * member. Nothing iterates a collection.
 */

const errMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error')

/** Short, unambiguous, and awkward to guess. No 0/O or 1/I. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function makeInviteCode(): string {
  const bytes = crypto.randomBytes(8)
  let code = ''
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return code
}

/**
 * The id of a reference, whether or not it has been populated.
 *
 * `members.user` is an ObjectId on a document read for writing and a user
 * object on one read for display. Comparing without this silently fails on the
 * populated shape -- `String({...})` is "[object Object]", which matches
 * nobody.
 */
function idOf(value: unknown): string {
  if (!value) return ''
  if (typeof value === 'string') return value
  const populated = value as { _id?: unknown }
  return String(populated._id ?? value)
}

interface MemberLike {
  user: unknown
  role: string
  visible?: boolean
}

/** The caller's membership, or null when they are not in the group. */
function membershipOf<T extends { members: MemberLike[] }>(
  group: T,
  userId: string,
): MemberLike | null {
  return group.members.find((member) => idOf(member.user) === String(userId)) ?? null
}

/**
 * Gives a community back the group slot a deleted group was holding.
 *
 * `groupCount` is what the free-tier ceiling is measured against, so a delete
 * that did not decrement it would make the count drift upwards for ever: a
 * community could be told "you have 3 of 3" while holding one group, and no
 * amount of tidying up would ever let them make another. That was survivable
 * while only an admin could create a group; it is not now that any member can
 * create one and change their mind.
 *
 * Guarded on `groupCount > 0` rather than trusting the schema's `min`, which
 * mongoose does not run on an update -- an underflow would otherwise leave a
 * negative count that reads as free capacity.
 *
 * That guard stops the count going negative and nothing else. Calling this
 * twice for one deleted group is still wrong and is prevented where it can
 * be: by `destroyGroup`, which only calls it for the request that actually
 * removed the group.
 */
async function releaseGroupSlot(communityId?: string): Promise<void> {
  if (!communityId) return
  await Community.updateOne(
    { _id: communityId, groupCount: { $gt: 0 } },
    { $inc: { groupCount: -1 } },
  )
}

/**
 * Removes a group and the records that only ever made sense inside it.
 *
 * Shared by the two ways a group ends -- its last owner leaving, and an
 * explicit delete -- because they must clean up identically. Returns whether
 * this call was the one that removed it.
 *
 * The group row goes first, alone, and everything after it is conditional on
 * the count that delete returns. Two requests to end the same group can race
 * (a double click, a client retry, two tabs): both read the group before
 * either commits, so both pass their checks, but only one `deleteOne`
 * matches. Without that receipt both would release a slot for one deleted
 * group, and since nothing ever recounts `groupCount`, the community would
 * keep the manufactured capacity for ever -- repeatable at will, which is
 * free groups above whatever ceiling it is on.
 *
 * The slot is released before the rest of the tidying, so a transient failure
 * on a large delete cannot leave a community paying for a group that no
 * longer exists.
 *
 * Comments are deliberately NOT removed. `groupMessage.ts` is explicit that a
 * message outlives the people in it -- that is why the author's name is
 * snapshotted and why withdrawal is a soft delete -- and one person ending a
 * group is not a reason to destroy irreversibly what fifty others wrote.
 * Nothing can read them once the group is gone; reclaiming the rows is a
 * retention sweep's business, not something that happens inside somebody's
 * DELETE.
 */
async function destroyGroup(groupId: string, communityId?: string): Promise<boolean> {
  const { deletedCount } = await ReadingGroup.deleteOne({ _id: groupId })
  if (!deletedCount) return false

  await releaseGroupSlot(communityId)

  try {
    await GroupProgress.deleteMany({ group: groupId })
  } catch (error) {
    // The group is gone and the slot is back. Orphaned positions are
    // unreachable and harmless, whereas failing here would return a 500 for a
    // destruction that already succeeded, lose the audit entry for it, and
    // send the caller into a retry that can only 404.
    console.error('[groups] could not clear positions for a deleted group', { groupId, error })
  }

  return true
}

/**
 * Writes down that a group was destroyed, and by whom.
 *
 * Every deletion, not only a member's. The brief was to account for what
 * non-admins do, but the entry somebody actually goes looking for is the one
 * explaining why a group they were reading in is not there any more, and at
 * that point it matters just as much whether an admin removed it.
 */
async function recordGroupDeletion(
  req: Request,
  group: { id: string; name: string; community?: string; messages?: number },
  reason: 'left' | 'deleted',
  communityRole?: CommunityRole,
): Promise<void> {
  await audit(req, {
    category: 'privileged',
    action: 'group.deleted',
    target: { type: 'group', id: group.id, label: group.name },
    metadata: {
      reason,
      /*
        The community role goes in the metadata, not in `actorRole`.

        `audit()` fills `actorRole` from the platform role when it is not
        given, and the `left` path has no community role to give -- so passing
        one here would store "admin" meaning community admin on one row and
        platform admin on the next, in the same column, with nothing to tell
        them apart.
      */
      ...(communityRole ? { communityRole } : {}),
      ...(group.community ? { community: group.community } : {}),
      /*
        How much writing the group took with it. The messages themselves are
        kept (see `destroyGroup`), so this is the number that tells whoever
        asks "the thread is gone, what happened to it" how much there is and
        whether it is worth recovering.
      */
      ...(group.messages === undefined ? {} : { messagesOrphaned: group.messages }),
    },
  })
}

/** The caller's role in a community, or undefined when they are not in it. */
async function communityRoleOf(
  communityId: string | undefined,
  userId: string,
): Promise<CommunityRole | undefined> {
  if (!communityId) return undefined
  const membership = await CommunityMember.findOne({ community: communityId, user: userId })
    .select('role')
    .lean()
  return membership?.role
}

/**
 * Why a group could not be started, in terms the person reading it can act on.
 *
 * Names the real numbers, because the allowance belongs to the community
 * rather than the caller: whoever hits the wall is usually not the person who
 * spent it, and "you have reached your limit" leaves them with nothing.
 *
 * It no longer tells them to delete a group. A member may only delete one
 * they started themselves and nobody else has joined, so "delete one that is
 * finished" was advice that ends in a 403 for exactly the person most likely
 * to read it; naming who can do it is the difference between a dead end and a
 * next step.
 *
 * And it says how many would have to go, not "one". After a downgrade -- a
 * plan dropping from twelve groups to three -- removing one leaves eleven and
 * refuses again, so "delete one" was not merely unhelpful there, it was
 * false.
 */
function groupCeilingRefusal(ceiling: number, have: number): string {
  const mustGo = have - ceiling + 1
  const removal =
    mustGo === 1
      ? 'One would have to be removed before another can start'
      : `${mustGo} would have to be removed before another can start`

  return (
    `This community allows ${ceiling} reading group${ceiling === 1 ? '' : 's'} and already has ${have}. ` +
    `${removal}, which a community moderator or admin can do -- or upgrade the community.`
  )
}

export const createGroup = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const name = String(req.body?.name ?? '').trim()

    if (!name) {
      return res.status(400).json({ message: 'A group needs a name' })
    }

    // A group may belong to a community, in which case the caller has to be a
    // member of it with permission to create one. Checked here rather than in
    // a separate route because everything else about making a group -- the
    // invite code, the owner membership, the retry on a code collision -- is
    // identical whether or not there is a community above it.
    const communityId = String(req.body?.community ?? '').trim()
    let community = null

    // Carried out of the block below so the audit entry can say what the
    // allowance looked like at the moment this group spent one of its slots.
    let membershipRole: CommunityRole | undefined
    let groupCeiling: number | null = null
    let groupsBefore = 0

    if (communityId) {
      if (!Types.ObjectId.isValid(communityId)) {
        return res.status(404).json({ message: 'That community could not be found' })
      }

      const membership = await CommunityMember.findOne({
        community: communityId,
        user: userId,
      }).lean()

      // Not a member means not found, so a stranger cannot confirm a private
      // community exists by being refused.
      if (!membership) {
        return res.status(404).json({ message: 'That community could not be found' })
      }
      membershipRole = membership.role

      if (!can(membership.role, 'createGroup')) {
        return res
          .status(403)
          .json({ message: 'You do not have permission to create a group here' })
      }

      /*
        The bound that is actually in force.

        The plan ceiling below is not: features ship ungated, so `ceilingFor`
        returns null on any deployment where nobody has turned the gate on,
        and the whole block is skipped. On its own that left one ordinary
        member and the 300-a-minute general rate limiter between a community
        and thousands of groups in its list and its activity feed -- with
        nobody below admin able to clear them up.

        So the cap is structural: per member, per community, counted over
        groups that still exist, and no payment lifts it. It applies to the
        rank this feature was opened to and not above it -- a moderator or
        admin running the community is not the risk this is about, and
        capping them would take away something they already had.
      */
      if (membership.role === 'member') {
        const started = await ReadingGroup.countDocuments({
          community: communityId,
          createdBy: userId,
        })

        if (started >= MAX_MEMBER_GROUPS) {
          return res.status(409).json({
            message: `You have started ${started} reading groups in this community. Finish or delete one before starting another.`,
          })
        }
      }

      /*
        The free ceiling on groups, if an administrator has turned it on.

        Checked against the denormalised count on the community rather than a
        fresh count over the groups collection: it is maintained on every
        create and every delete, so this costs one small indexed read.
      */
      const ceiling = await ceilingFor(
        { subjectType: 'community', subject: communityId },
        'communities.unlimitedGroups',
      )
      groupCeiling = ceiling

      /*
        null is no ceiling, which is what an ungated feature returns -- so this
        stays inert until somebody decides to charge, exactly as before.

        Checked at creation only. A community that drops to a smaller plan
        keeps every group it already has and simply cannot add another until
        it is back under; nothing here sweeps or hides what exists.
      */
      if (ceiling !== null) {
        const current = await Community.findById(communityId).select('groupCount').lean()
        const have = current?.groupCount ?? 0
        groupsBefore = have

        if (have >= ceiling) {
          return refusePayment(
            res,
            'communities.unlimitedGroups',
            ceiling === 0
              ? 'Reading groups are part of a paid plan. Upgrade this community to start one.'
              : groupCeilingRefusal(ceiling, have),
            ceiling,
            // Weighed against the community, so the offer belongs to the
            // community -- and the client cannot work that out from the
            // feature key alone.
            { type: 'community', id: communityId },
          )
        }
      }

      community = communityId
    }

    // Retried rather than checked-then-written: two people creating a group at
    // the same moment could otherwise pass the same check and collide on the
    // unique index.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const group = await ReadingGroup.create({
          name,
          description: String(req.body?.description ?? '').trim() || undefined,
          createdBy: userId,
          community: community ?? undefined,
          members: [{ user: userId, role: 'owner', visible: true, joinedAt: new Date() }],
          inviteCode: makeInviteCode(),
        })

        // The count is denormalised onto the community so the list screen does
        // not have to count groups per community on every read.
        if (community) {
          await Community.updateOne({ _id: community }, { $inc: { groupCount: 1 } })

          const actor = await User.findById(userId).select('username').lean()

          await recordActivity({
            community,
            actor: userId,
            actorName: actor?.username ?? 'A reader',
            type: 'GROUP_CREATED',
            subject: group.name,
            targetRoute: 'group',
            targetId: String(group._id),
          })

          /*
            Every creation in a community, and kept for good.

            Both halves of that were the other way round and both were wrong.
            It skipped admins, which meant that once the activity row and an
            `activity` audit entry had aged out at ninety days there was no
            record of any group creation at all, only `createdBy` on whatever
            still existed. And the group slot it spends is held indefinitely,
            so "who used these up" is asked long after ninety days -- an
            answer that expires while the condition it explains is still in
            force is not an answer.

            `privileged` is the category for that retention, and the volume
            justifies it: a community makes a handful of groups, not a feed.
          */
          await audit(req, {
            category: 'privileged',
            action: 'group.created',
            target: { type: 'group', id: group._id, label: group.name },
            actorName: actor?.username,
            metadata: {
              community,
              // In the metadata rather than `actorRole`, which audit() fills
              // from the platform role -- see recordGroupDeletion.
              ...(membershipRole ? { communityRole: membershipRole } : {}),
              /*
                What the allowance looked like at the moment it was spent,
                which is the part that cannot be reconstructed afterwards.
                Omitted entirely while the feature is ungated: there is no
                allowance then, and a recorded zero would read as one.
              */
              ...(groupCeiling === null
                ? {}
                : { ceiling: groupCeiling, countBefore: groupsBefore }),
            },
          })
        }

        return res.status(201).json({ group })
      } catch (error) {
        const duplicate = (error as { code?: number })?.code === 11000
        if (!duplicate) throw error
      }
    }

    return res.status(500).json({ message: 'Could not allocate an invite code' })
  } catch (error) {
    return res.status(500).json({ message: 'Error creating group', error: errMessage(error) })
  }
}

/**
 * The groups the caller belongs to.
 *
 * One indexed query, and deliberately without books or the schedule: the list
 * screen shows a name, a member count and a book count, so sending the rest
 * would be paying to serialise what nothing renders.
 */
export const listGroups = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id

    const groups = await ReadingGroup.find({ 'members.user': userId })
      .select('name description createdBy members books updatedAt community')
      .sort({ updatedAt: -1 })
      .limit(100)
      .populate('members.user', 'username profilePicture')
      .lean()

    /*
      Which of these a lapsed community cannot open.

      Returned as a flag rather than by filtering them out. Somebody whose
      subscription ran out needs to see that their groups still exist -- a
      list that quietly got shorter reads as data loss, and no amount of
      "nothing was deleted" afterwards undoes that first impression.
    */
    const locked = await lockedGroupsAcross(
      groups.map((group) => (group.community ? String(group.community) : '')),
    )

    return res.json({
      groups: groups.map((group) => ({
        _id: group._id,
        name: group.name,
        description: group.description,
        memberCount: group.members.length,
        bookCount: group.books.length,
        members: group.members.slice(0, 5).map((member) => member.user),
        updatedAt: group.updatedAt,
        locked: locked.has(String(group._id)),
      })),
    })
  } catch (error) {
    return res.status(500).json({ message: 'Error loading groups', error: errMessage(error) })
  }
}

/**
 * One group, with everything its screen draws.
 *
 * Three queries whatever the size of the group: the group, its books, and every
 * member's position in one go. A per-member or per-book query here would be the
 * obvious way to write it and would cost fifty round trips on a full group.
 */
export const getGroup = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id

    const group = await ReadingGroup.findById(req.params.groupId)
      .populate('members.user', 'username profilePicture')
      .lean()

    if (!group) return res.status(404).json({ message: 'Group not found' })
    if (!membershipOf(group, userId)) {
      // Not "forbidden": which groups exist is not something a non-member needs
      // to learn from us.
      return res.status(404).json({ message: 'Group not found' })
    }

    const bookIds = group.books.map((entry) => entry.book)

    const [books, positions] = await Promise.all([
      Book.find({ _id: { $in: bookIds } })
        .select('title coverImageUrl fileUrl pages')
        .lean(),
      GroupProgress.find({ group: group._id }).select('book user lastPageRead minutes').lean(),
    ])

    // Members who have opted out are still shown as members -- the group can
    // see they are taking part -- but their pages are withheld here rather than
    // in the client, so they never leave the server.
    const hidden = new Set(
      group.members.filter((member) => member.visible === false).map((member) => idOf(member.user)),
    )

    return res.json({
      group: {
        _id: group._id,
        name: group.name,
        description: group.description,
        inviteCode: group.inviteCode,
        createdBy: group.createdBy,
        members: group.members,
        schedule: group.schedule,
        books: group.books.map((entry) => ({
          ...entry,
          detail: books.find((book) => String(book._id) === String(entry.book)) ?? null,
        })),
        progress: positions.filter((position) => !hidden.has(String(position.user))),
      },
    })
  } catch (error) {
    return res.status(500).json({ message: 'Error loading group', error: errMessage(error) })
  }
}

/**
 * Joins a group by presenting its code.
 *
 * The only way in. There is no endpoint that adds somebody else, because the
 * consent model rests on the reader doing this themselves.
 */
export const joinGroup = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const code = String(req.body?.inviteCode ?? '')
      .trim()
      .toUpperCase()

    if (!code) return res.status(400).json({ message: 'An invite code is required' })

    const group = await ReadingGroup.findOne({ inviteCode: code })
    if (!group) return res.status(404).json({ message: 'That invite code does not match a group' })

    if (membershipOf(group, userId)) {
      return res.json({ group })
    }

    if (group.members.length >= MAX_MEMBERS) {
      return res.status(409).json({ message: 'This group is full' })
    }

    group.members.push({
      user: new Types.ObjectId(userId),
      role: 'member',
      visible: true,
      joinedAt: new Date(),
    })
    await group.save()

    return res.status(201).json({ group })
  } catch (error) {
    return res.status(500).json({ message: 'Error joining group', error: errMessage(error) })
  }
}

/**
 * Leaves, taking every position in the group with it.
 *
 * The group survives unless the person leaving was the last one in it.
 */
export const leaveGroup = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const groupId = req.params.groupId

    const group = await ReadingGroup.findById(groupId)
    if (!group) return res.status(404).json({ message: 'Group not found' })

    const membership = membershipOf(group, userId)
    if (!membership) return res.status(404).json({ message: 'Group not found' })

    const owners = group.members.filter((member) => member.role === 'owner')
    const remaining = group.members.filter((member) => idOf(member.user) !== String(userId))

    // The last owner leaving an empty group takes it with them: there is
    // nobody to read it and nobody to manage it.
    if (membership.role === 'owner' && owners.length === 1 && remaining.length === 0) {
      // Through the shared teardown, so this path releases the community's
      // group slot too. It did not before, and a community that lost groups
      // this way could end up permanently at its ceiling with nothing to show
      // for it.
      const community = group.community ? String(group.community) : undefined
      const messages = await GroupMessage.countDocuments({ group: groupId })

      // Only the request that actually removed the group writes the entry, so
      // two concurrent departures cannot record the same deletion twice.
      if (await destroyGroup(String(groupId), community)) {
        await recordGroupDeletion(
          req,
          { id: String(groupId), name: group.name, community, messages },
          'left',
        )
      }

      return res.json({ message: 'Group deleted' })
    }

    /*
      The last owner leaving a group other people are still in hands it over
      instead of ending it.

      It used to destroy the group, which meant one person could take a
      fifty-reader group and everything written in it with them on their way
      out -- the same destruction `deleteGroup` refuses them, through a door
      marked "leave". Nobody else consented to that, and the problem it was
      solving was only that the group would be left with nobody able to manage
      it. Promoting somebody solves that without the collateral.

      The longest-standing remaining member: the arbitrary choice that is
      hardest to game, since the alternative -- whoever joined last -- can be
      arranged by the person leaving.
    */
    if (membership.role === 'owner' && owners.length === 1 && remaining.length > 0) {
      const successor = remaining.reduce((oldest, member) =>
        member.joinedAt.getTime() < oldest.joinedAt.getTime() ? member : oldest,
      )
      successor.role = 'owner'
    }

    group.members = remaining as typeof group.members
    await group.save()

    // Nothing of theirs is left behind in a group they have left.
    await GroupProgress.deleteMany({ group: groupId, user: userId })

    return res.json({ message: 'Left group' })
  } catch (error) {
    return res.status(500).json({ message: 'Error leaving group', error: errMessage(error) })
  }
}

/**
 * Deletes a group outright.
 *
 * Two callers, with different standing. The reader who started the group may
 * end it while it is still only theirs -- an undo, not an administrative act,
 * and see `canDeleteGroup` for why that is not a rank question. Once other
 * readers have joined, it takes `deleteGroup` in the community above it,
 * which is RANK.moderator: removing a group people are in destroys their
 * positions and puts their conversation beyond reach, and one member does not
 * get to do that to fifty others.
 *
 * Deliberately not open to a group `owner` who did not start the group: a
 * second owner was promoted to help run it, not to be able to end it. For the
 * same reason it is not open to a creator who has left -- somebody who handed
 * the group on has less standing than the people still in it, not more.
 *
 * Nothing here is driven by billing. A group at or over a lapsed community's
 * ceiling is locked, never deleted; this endpoint only ever runs because a
 * person asked for it.
 */
export const deleteGroup = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const { groupId } = req.params

    // Checked before the lookup: a malformed id throws a CastError inside
    // findById, which this handler would otherwise report as a 500 for what
    // is plainly a request for something that cannot exist.
    if (!Types.ObjectId.isValid(String(groupId))) {
      return res.status(404).json({ message: 'Group not found' })
    }

    const group = await ReadingGroup.findById(groupId)
    if (!group) return res.status(404).json({ message: 'Group not found' })

    const community = group.community ? String(group.community) : undefined
    const communityRole = await communityRoleOf(community, userId)
    const membership = membershipOf(group, userId)

    /*
      The creator, and still in the group.

      `idOf` rather than `String()`: `createdBy` is a bare id on this read, but
      one added `.populate('createdBy')` anywhere would make `String()` return
      "[object Object]" and quietly lock every creator out of their own group.
      That is the whole reason `idOf` exists.

      Requiring current membership closes a gap that behaved differently for
      no good reason: a creator who had handed the group over and left could
      still delete it if the group sat in a community they remained in, while
      the same person with the same standing over a standalone group got a
      404. The question is identical; the answer should not depend on an
      unrelated attribute.
    */
    const isCreator = Boolean(membership) && idOf(group.createdBy) === String(userId)
    const hasOtherMembers = group.members.length > 1

    /*
      Not in the group and not in the community above it means this caller
      does not get to learn the group exists at all.

      Deliberately looser than `getGroup`, which admits only group members: a
      community member already sees every group in the community through
      `listCommunityGroups`, so refusing them here with a 403 discloses
      nothing new -- and an admin who never joined a group still has to be
      able to remove it.
    */
    if (!membership && !communityRole) {
      return res.status(404).json({ message: 'Group not found' })
    }

    if (!canDeleteGroup({ role: communityRole, isCreator, hasOtherMembers })) {
      // The creator of a group other readers have joined is told something
      // different, because the refusal is about those readers and there is
      // another door: leaving, which ends the group only if nobody is left to
      // run it.
      if (isCreator && hasOtherMembers) {
        return res.status(403).json({
          message:
            'Other readers have joined this group, so removing it is a community moderator or admin call. You can leave it instead.',
        })
      }

      return res.status(403).json({
        message:
          'Only the reader who started this group, or a community moderator or admin, can delete it',
      })
    }

    const name = group.name
    const messages = await GroupMessage.countDocuments({ group: groupId })

    // A concurrent delete may have got there first. The group is gone either
    // way, which is what this caller asked for, so the response is the same --
    // but only the request that removed it releases the slot and writes the
    // entry.
    if (await destroyGroup(String(groupId), community)) {
      await recordGroupDeletion(
        req,
        { id: String(groupId), name, community, messages },
        'deleted',
        communityRole,
      )
    }

    return res.json({ message: 'Group deleted' })
  } catch (error) {
    return res.status(500).json({ message: 'Error deleting group', error: errMessage(error) })
  }
}

/** Shows or hides the caller's own pages within one group. */
export const setVisibility = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const visible = Boolean(req.body?.visible)

    // A positional update rather than load-modify-save: it touches one field of
    // one member and cannot lose a concurrent change to the rest of the group.
    const result = await ReadingGroup.updateOne(
      { _id: req.params.groupId, 'members.user': userId },
      { $set: { 'members.$.visible': visible } },
    )

    if (result.matchedCount === 0) return res.status(404).json({ message: 'Group not found' })
    return res.json({ visible })
  } catch (error) {
    return res.status(500).json({ message: 'Error updating visibility', error: errMessage(error) })
  }
}

/** Adds a book the caller owns to the group. */
export const addBook = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const { bookId } = req.body ?? {}

    if (!bookId || !Types.ObjectId.isValid(String(bookId))) {
      return res.status(400).json({ message: 'A book is required' })
    }

    // Only a book of your own may be shared into a group.
    const book = await Book.findOne({ _id: bookId, uploadedBy: userId }).select('_id').lean()
    if (!book) return res.status(404).json({ message: 'Book not found in your library' })

    const group = await ReadingGroup.findOne({ _id: req.params.groupId, 'members.user': userId })
    if (!group) return res.status(404).json({ message: 'Group not found' })

    if (group.books.some((entry) => String(entry.book) === String(bookId))) {
      return res.json({ group })
    }

    if (group.books.length >= MAX_BOOKS) {
      return res.status(409).json({ message: 'This group already holds the most books it can' })
    }

    group.books.push({
      book: new Types.ObjectId(String(bookId)),
      addedBy: new Types.ObjectId(userId),
      addedAt: new Date(),
    })
    await group.save()

    return res.status(201).json({ group })
  } catch (error) {
    return res.status(500).json({ message: 'Error adding book', error: errMessage(error) })
  }
}

/**
 * Removes a book from the group, and with it everyone's access.
 *
 * Whoever added it, or an owner. The positions go too: they describe reading in
 * a book the group no longer holds.
 */
export const removeBook = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const { groupId, bookId } = req.params

    const group = await ReadingGroup.findById(groupId)
    if (!group) return res.status(404).json({ message: 'Group not found' })

    const membership = membershipOf(group, userId)
    if (!membership) return res.status(404).json({ message: 'Group not found' })

    const entry = group.books.find((item) => String(item.book) === String(bookId))
    if (!entry) return res.status(404).json({ message: 'That book is not in this group' })

    if (membership.role !== 'owner' && String(entry.addedBy) !== String(userId)) {
      return res.status(403).json({ message: 'Only the reader who added this book can remove it' })
    }

    group.books = group.books.filter(
      (item) => String(item.book) !== String(bookId),
    ) as typeof group.books
    group.schedule = group.schedule.filter(
      (target) => String(target.book) !== String(bookId),
    ) as typeof group.schedule
    await group.save()

    await GroupProgress.deleteMany({ group: groupId, book: bookId })

    return res.json({ message: 'Book removed' })
  } catch (error) {
    return res.status(500).json({ message: 'Error removing book', error: errMessage(error) })
  }
}

/** Sets what the group is aiming to have read, and by when. */
export const setTarget = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const { bookId, targetPage, dueAt } = req.body ?? {}

    const page = Number(targetPage)
    const due = new Date(String(dueAt))

    if (!bookId || !Number.isFinite(page) || page < 1 || Number.isNaN(due.getTime())) {
      return res.status(400).json({ message: 'A book, a page and a date are required' })
    }

    const group = await ReadingGroup.findOne({ _id: req.params.groupId, 'members.user': userId })
    if (!group) return res.status(404).json({ message: 'Group not found' })

    if (!group.books.some((entry) => String(entry.book) === String(bookId))) {
      return res.status(400).json({ message: 'That book is not in this group' })
    }

    const existing = group.schedule.find((target) => String(target.book) === String(bookId))
    if (existing) {
      existing.targetPage = Math.round(page)
      existing.dueAt = due
    } else {
      group.schedule.push({
        book: new Types.ObjectId(String(bookId)),
        targetPage: Math.round(page),
        dueAt: due,
      })
    }

    await group.save()
    return res.json({ schedule: group.schedule })
  } catch (error) {
    return res.status(500).json({ message: 'Error setting target', error: errMessage(error) })
  }
}

/**
 * Records how far the caller has read in a group's book.
 *
 * An upsert against the unique key, so it is one round trip whether or not a
 * position exists, and two readers turning a page at the same moment cannot
 * produce two rows. Progress only ever moves forward, for the same reason it
 * does in a personal library: a phone syncing an old position should not undo
 * what the web already recorded.
 */
export const recordProgress = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const { groupId } = req.params
    const { bookId, lastPageRead, minutes } = req.body ?? {}

    const page = Number(lastPageRead)
    if (!bookId || !Number.isFinite(page) || page < 0) {
      return res.status(400).json({ message: 'A book and a page are required' })
    }

    const member = await ReadingGroup.findOne({ _id: groupId, 'members.user': userId })
      .select('_id books')
      .lean()

    if (!member) return res.status(404).json({ message: 'Group not found' })
    if (!member.books.some((entry) => String(entry.book) === String(bookId))) {
      return res.status(400).json({ message: 'That book is not in this group' })
    }

    const read = Number(minutes)

    const progress = await GroupProgress.findOneAndUpdate(
      { group: groupId, book: bookId, user: userId },
      {
        $max: { lastPageRead: Math.round(page) },
        $inc: { minutes: Number.isFinite(read) && read > 0 ? Math.round(read) : 0 },
        $setOnInsert: { group: groupId, book: bookId, user: userId },
      },
      { upsert: true, new: true },
    ).lean()

    return res.json({ progress })
  } catch (error) {
    return res.status(500).json({ message: 'Error recording progress', error: errMessage(error) })
  }
}

/** Issues a new invite code, retiring the old one. */
export const rotateInvite = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id

    const group = await ReadingGroup.findOne({ _id: req.params.groupId, 'members.user': userId })
    if (!group) return res.status(404).json({ message: 'Group not found' })

    if (membershipOf(group, userId)?.role !== 'owner') {
      return res.status(403).json({ message: 'Only an owner can change the invite code' })
    }

    for (let attempt = 0; attempt < 5; attempt += 1) {
      group.inviteCode = makeInviteCode()
      try {
        await group.save()
        return res.json({ inviteCode: group.inviteCode })
      } catch (error) {
        if ((error as { code?: number })?.code !== 11000) throw error
      }
    }

    return res.status(500).json({ message: 'Could not allocate an invite code' })
  } catch (error) {
    return res.status(500).json({ message: 'Error rotating invite', error: errMessage(error) })
  }
}
