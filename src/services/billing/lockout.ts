import type { NextFunction, Request, Response } from 'express'

import CommunityMember from '../../models/communityMember.js'
import ReadingGroup from '../../models/readingGroup.js'
import Subscription from '../../models/subscription.js'
import { allowanceFor } from './entitlements.js'

/**
 * What a lapsed subscription takes back, and what it leaves alone.
 *
 * Two ways to end up under a smaller allowance, and they are not the same
 * thing. Choosing a cheaper plan is a decision somebody made on purpose, and
 * punishing it by putting their own work out of reach is how you turn a
 * downgrade into a cancellation. Simply not paying is different: the excess is
 * held until they renew.
 *
 * Held, never deleted, and never hidden. A locked group still appears in the
 * list with its name and its member count -- what stops is opening it. Someone
 * who cannot see that their work still exists does not believe it is coming
 * back, and "we deleted nothing" is worth nothing if the screen looks like we
 * did.
 *
 * The oldest survive. If the free tier allows three and there are eight, the
 * three oldest stay open: those are most likely the ones that predate the
 * subscription, so a lapse returns the community to roughly what it had before
 * it ever paid, rather than to an arbitrary three.
 *
 * Only reading groups are locked. A buddy pair has two people in it, and
 * locking one because the other stopped paying would take something away from
 * somebody who is fully paid up -- so pairs are left alone. Offline downloads
 * live on a device this server cannot reach, so the lapse is reported in the
 * client limits payload and the app decides. Neither of those is an oversight;
 * both are the limit of what can be enforced honestly from here.
 */

export type Standing = 'none' | 'live' | 'lapsed'

/**
 * Whether this subject is paying, has stopped, or never started.
 *
 * `lapsed` covers an expired renewal and a cancellation that has run out
 * alike. Both mean the same thing to the person: the money stopped, and so
 * did the allowance.
 */
export async function standingOf(context: {
  subjectType: 'user' | 'community'
  subject: string
}): Promise<Standing> {
  const now = new Date()

  const live = await Subscription.exists({
    subjectType: context.subjectType,
    subject: context.subject,
    status: { $in: ['active', 'past_due', 'cancelling'] },
    $or: [{ currentPeriodEnd: { $gt: now } }, { graceUntil: { $gt: now } }],
  })
  if (live) return 'live'

  const ever = await Subscription.exists({
    subjectType: context.subjectType,
    subject: context.subject,
  })
  return ever ? 'lapsed' : 'none'
}

/**
 * The groups a community cannot open until it renews.
 *
 * Empty for everyone who is paying, everyone who never paid, and every
 * community still inside its allowance -- which is to say, empty almost
 * always. The query only runs once those cheap checks fail.
 */
export async function lockedGroupsIn(communityId: string): Promise<Set<string>> {
  const context = { subjectType: 'community' as const, subject: communityId }

  const standing = await standingOf(context)
  if (standing !== 'lapsed') return new Set()

  const limit = await allowanceFor(context, 'communities.unlimitedGroups')
  // null is no ceiling: the feature is ungated, so there is nothing to lock.
  if (limit === null) return new Set()

  const groups = await ReadingGroup.find({ community: communityId })
    .sort({ createdAt: 1 })
    .select('_id')
    .lean()

  if (groups.length <= limit) return new Set()
  return new Set(groups.slice(limit).map((group) => String(group._id)))
}

/** Locked ids across several communities at once, for a list screen. */
export async function lockedGroupsAcross(communityIds: string[]): Promise<Set<string>> {
  const distinct = [...new Set(communityIds.filter(Boolean))]
  if (distinct.length === 0) return new Set()

  const sets = await Promise.all(distinct.map((id) => lockedGroupsIn(id)))

  const all = new Set<string>()
  for (const set of sets) for (const id of set) all.add(id)
  return all
}

/**
 * Refuses a locked group, for every route that takes a `:groupId`.
 *
 * Mounted once rather than written into each handler. There are eleven of
 * them, including the message endpoints, and the one that gets forgotten is
 * the one somebody finds.
 *
 * Leaving is deliberately still allowed. A lock must never be a trap: someone
 * who wants out of a group they cannot open should not have to pay first.
 */
export async function refuseLockedGroup(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const groupId = String(req.params.groupId ?? '')
    if (!groupId) return next()

    // DELETE /:groupId/members/me -- the way out stays open.
    if (req.method === 'DELETE' && req.path.endsWith('/members/me')) return next()

    /*
      DELETE /:groupId -- so is the way to tidy up.

      Leaving a group you are the last owner of already deletes it, and that
      path is exempt above, so refusing the explicit delete would only mean
      the same destruction by a less obvious door. Worse, a community over its
      ceiling cannot open its locked groups and would not be able to remove
      them either, which is the definition of a trap. We never delete anything
      because of a money event; this is a person choosing to.
    */
    if (req.method === 'DELETE' && req.path === '/') return next()

    const group = await ReadingGroup.findById(groupId).select('community members').lean()
    if (!group?.community) return next()

    /*
      Refuse only somebody who is actually in the group.

      This middleware is mounted on `/:groupId` ahead of every handler, and it
      used to answer before any of them had checked who was asking -- so a 402
      told any account at all that a particular group exists and is locked,
      which `getGroup` goes out of its way not to say ("which groups exist is
      not something a non-member needs to learn from us", and it answers 404).
      Letting a stranger past hands them to that 404 instead, which is the
      answer they should have had all along.
    */
    const inGroup = (group.members ?? []).some(
      (member) => String(member.user) === String(req.user?.id),
    )
    if (!inGroup) return next()

    const locked = await lockedGroupsIn(String(group.community))
    if (!locked.has(groupId)) return next()

    /*
      Who can act on this, which is not always the person reading it.

      A reading group takes members by invite code and never consults
      `CommunityMember`, so a group can contain people who are not in the
      community above it. Naming the community to one of them was two
      mistakes at once: it handed out the id of a community that may be
      hidden, and it pointed them at a plans page that answers 404 to
      non-members -- turning a refusal into a wall, which is the opposite of
      what carrying the subject was for.

      So the subject travels only to somebody who could follow it, and
      everybody else is told plainly that it is not their decision.
    */
    const inCommunity = await CommunityMember.exists({
      community: group.community,
      user: req.user?.id,
    })

    res.status(402).json({
      message: inCommunity
        ? 'This group is locked because the community subscription lapsed. Nothing has been deleted — renew to open it again.'
        : 'This group is locked because the community that runs it has a lapsed subscription. Nothing has been deleted — it will open again when they renew.',
      feature: 'communities.unlimitedGroups',
      upgradeRequired: true,
      locked: true,
      ...(inCommunity
        ? { subjectType: 'community', subjectId: String(group.community) }
        : {}),
    })
  } catch {
    /*
      A failure here must not lock people out. If we cannot work out whether a
      group is locked, it is not -- the worst case is that a lapsed community
      keeps reaching a group for a little longer, which is survivable in a way
      that refusing a paid-up community is not.
    */
    next()
  }
}
