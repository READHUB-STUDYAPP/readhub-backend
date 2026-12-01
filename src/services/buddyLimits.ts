import { may } from './billing/entitlements.js'

/**
 * How much of Reading Buddy one account may use.
 *
 * The limits live behind this one function rather than as bare numbers in the
 * controllers, because the PRD's requirement is that limits are *enforced*, and
 * the thing that makes that true is having exactly one place that decides.
 *
 * The free numbers are chosen to let the feature prove itself: one buddy is the
 * relationship the MVP is testing, and five outstanding requests is enough to
 * ask around without becoming a way to message strangers in bulk.
 *
 * This used to decide from `user.role` alone, which meant somebody who had paid
 * for a plan listing these features still got free-tier limits -- the one
 * outcome a payment system must never produce. It now asks the entitlement
 * layer, so what a subscriber bought is what they get.
 *
 * Note how the two questions differ. `advancedFilters` is a switch, so it is
 * asked as one. The pair count is a quantity, and a quantity has no sensible
 * "ungated" reading -- ungating it would mean *no* ceiling for anybody -- so
 * the key instead decides which of two ceilings applies. Both keys are seeded
 * as gated (see `seedLegacyGates`) precisely so this reads the same way the
 * free tier always has.
 */

export type BuddyTier = 'free' | 'premium'

export interface BuddyLimits {
  tier: BuddyTier
  /** Live pairs allowed at once. */
  activeBuddies: number
  /** Requests that may sit unanswered at once. */
  pendingRequests: number
  /** Whether the extra discovery filters are available. */
  advancedFilters: boolean
}

const FREE: BuddyLimits = {
  tier: 'free',
  activeBuddies: 1,
  pendingRequests: 5,
  advancedFilters: false,
}

const PREMIUM: BuddyLimits = {
  tier: 'premium',
  activeBuddies: 10,
  pendingRequests: 25,
  advancedFilters: true,
}

/**
 * The limits for one account.
 *
 * Takes the user rather than an id so the caller passes what it already has,
 * and the id separately because entitlements are keyed on the subject.
 * Administrators are given the premium shape -- not as a perk, but so that
 * anyone moderating the feature can actually reach the pairs they moderate.
 */
export async function limitsFor(
  user: { role?: string } | null | undefined,
  userId?: string,
): Promise<BuddyLimits> {
  // `admin` is the only elevated role the User model defines.
  if (user?.role === 'admin') return PREMIUM
  if (!userId) return FREE

  const context = { subjectType: 'user' as const, subject: userId }

  const [extraPairs, advancedFilters] = await Promise.all([
    may(context, 'buddies.extraActivePairs'),
    may(context, 'buddies.advancedFilters'),
  ])

  if (!extraPairs && !advancedFilters) return FREE
  if (extraPairs && advancedFilters) return PREMIUM

  // A plan that includes one but not the other. Rare, but an administrator can
  // build it, and silently rounding it to a whole tier would sell something
  // other than what the plan's own feature list says.
  return {
    tier: extraPairs ? 'premium' : 'free',
    activeBuddies: extraPairs ? PREMIUM.activeBuddies : FREE.activeBuddies,
    pendingRequests: extraPairs ? PREMIUM.pendingRequests : FREE.pendingRequests,
    advancedFilters,
  }
}

export { FREE as FREE_LIMITS, PREMIUM as PREMIUM_LIMITS }
