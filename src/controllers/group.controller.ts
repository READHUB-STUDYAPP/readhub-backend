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
  isAdminRole,
  type CommunityRole,
} from '../models/communityMember.js'
import GroupMessage from '../models/groupMessage.js'
import ReadingGroup, { MAX_BOOKS, MAX_MEMBERS } from '../models/readingGroup.js'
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
 * mongoose does not run on an update -- a double delete would otherwise leave
 * a negative count that reads as free capacity.
 */
async function releaseGroupSlot(communityId?: string): Promise<void> {
  if (!communityId) return
  await Community.updateOne(
    { _id: communityId, groupCount: { $gt: 0 } },
    { $inc: { groupCount: -1 } },
  )
}

/**
 * Removes a group and everything that only made sense inside it.
 *
 * Shared by the two ways a group ends -- its last owner leaving, and an
 * explicit delete -- because they must clean up identically. The comments go
 * too: a conversation with no group to belong to is unreachable, and leaving
 * it behind would mean the collection grows for ever with rows nothing can
 * read.
 */
async function destroyGroup(groupId: string, communityId?: string): Promise<void> {
  await Promise.all([
    ReadingGroup.deleteOne({ _id: groupId }),
    GroupProgress.deleteMany({ group: groupId }),
    GroupMessage.deleteMany({ group: groupId }),
  ])
  await releaseGroupSlot(communityId)
}

/**
 * Writes down that a group was destroyed, and by whom.
 *
 * Every deletion, not only a member's. The brief was to account for what
 * non-admins do, but the entry that somebody actually goes looking for is the
 * one explaining why a group they were reading in is not there any more, and
 * at that point it matters just as much whether an admin removed it. It is one
 * small insert on a rare action, and `actorRole` keeps the two apart for
 * anyone filtering.
 */
async function recordGroupDeletion(
  req: Request,
  group: { id: string; name: string; community?: string },
  reason: 'left' | 'deleted',
  actorRole?: CommunityRole,
): Promise<void> {
  await audit(req, {
    category: 'privileged',
    action: 'group.deleted',
    target: { type: 'group', id: group.id, label: group.name },
    actorRole,
    metadata: {
      reason,
      ...(group.community ? { community: group.community } : {}),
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
              : /*
                   The numbers, spelled out.

                   Any member can create a group now, and the allowance is the
                   community's rather than theirs -- so whoever hits this wall
                   is usually not the person who used the slots up, and quite
                   possibly the owner. "You have reached your limit" leaves
                   them with nothing to act on; naming the ceiling and the
                   count tells them whether to go and delete something or to
                   go and upgrade.
                */
                `This community allows ${ceiling} reading group${ceiling === 1 ? '' : 's'} and already has ${have}. Delete one that is finished, or upgrade the community.`,
            ceiling,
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
            Audited only when an ordinary member did it.

            The group slot belongs to the community, so a member creating a
            group spends something that is not theirs, and the owner who
            later cannot create their own is owed an answer to "who used
            these up". An admin creating a group in a community they run
            raises no such question, and auditing it would bury the entries
            that do under the ones that do not -- the activity feed above
            already covers the ordinary case for everyone.
          */
          if (!isAdminRole(membershipRole)) {
            await audit(req, {
              category: 'activity',
              action: 'group.created',
              target: { type: 'group', id: group._id, label: group.name },
              actorName: actor?.username,
              actorRole: membershipRole,
              metadata: {
                community,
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

/** Leaves, taking every position in the group with it. */
export const leaveGroup = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const groupId = req.params.groupId

    const group = await ReadingGroup.findById(groupId)
    if (!group) return res.status(404).json({ message: 'Group not found' })

    const membership = membershipOf(group, userId)
    if (!membership) return res.status(404).json({ message: 'Group not found' })

    // The last owner leaving would strand the group with nobody able to manage
    // it, so the group goes with them.
    const owners = group.members.filter((member) => member.role === 'owner')
    if (membership.role === 'owner' && owners.length === 1) {
      // Through the shared teardown, so this path releases the community's
      // group slot too. It did not before, and a community that lost groups
      // this way could end up permanently at its ceiling with nothing to show
      // for it.
      const community = group.community ? String(group.community) : undefined
      await destroyGroup(String(groupId), community)
      await recordGroupDeletion(req, { id: String(groupId), name: group.name, community }, 'left')
      return res.json({ message: 'Group deleted' })
    }

    group.members = group.members.filter(
      (member) => idOf(member.user) !== String(userId),
    ) as typeof group.members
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
 * Two callers, with different standing. The reader who created the group may
 * always delete it -- see `canDeleteGroup` for why that is not a rank
 * question. Anyone else needs `deleteGroup` in the community above it, which
 * is RANK.admin, so one member cannot remove another member's group.
 *
 * Deliberately not open to a group `owner` who did not create the group: a
 * second owner was promoted to help run it, not to be able to end it. The
 * original creator and a community admin can both still do that.
 *
 * Nothing here is driven by billing. A group at or over a lapsed community's
 * ceiling is locked, never deleted; this endpoint only ever runs because a
 * person asked for it.
 */
export const deleteGroup = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id
    const { groupId } = req.params

    const group = await ReadingGroup.findById(groupId)
    if (!group) return res.status(404).json({ message: 'Group not found' })

    const isCreator = String(group.createdBy) === String(userId)
    const community = group.community ? String(group.community) : undefined
    const communityRole = await communityRoleOf(community, userId)

    /*
      Not in the group and not in the community above it means this caller
      does not get to learn the group exists at all.

      Deliberately looser than `getGroup`, which admits only group members: a
      community member already sees every group in the community through
      `listCommunityGroups`, so refusing them here with a 403 discloses
      nothing new -- and an admin who never joined a group still has to be
      able to remove it.
    */
    if (!membershipOf(group, userId) && !communityRole) {
      return res.status(404).json({ message: 'Group not found' })
    }

    if (!canDeleteGroup({ role: communityRole, isCreator })) {
      return res.status(403).json({
        message: 'Only the reader who created this group, or a community admin, can delete it',
      })
    }

    const name = group.name

    await destroyGroup(String(groupId), community)
    await recordGroupDeletion(
      req,
      { id: String(groupId), name, community },
      'deleted',
      communityRole,
    )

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
