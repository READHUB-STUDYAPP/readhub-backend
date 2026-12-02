import { allowanceFor, may } from './billing/entitlements.js'

/**
 * How much of Reading Buddy one account may use.
 *
 * The limits live behind this one function rather than as bare numbers in the
 * controllers, because the PRD's requirement is that limits are *enforced*,
 * and the thing that makes that true is having exactly one place that decides.
 *
 * This has been wrong twice, in opposite directions, and both shapes are worth
 * remembering. First it decided from `user.role` alone, so somebody who had
 * paid for a plan listing these features still got free-tier limits -- the one
 * outcome a payment system must never produce. Then it asked the entitlement
 * layer, but only as a yes/no, which meant exactly two tiers could ever
 * exist: the hardcoded free numbers and the hardcoded premium ones. An
 * administrator could create a "Basic" plan priced between them and it would
 * silently grant the full premium allowance.
 *
 * Now the number comes from the plan, and there is no PREMIUM constant left to
 * drift away from what is being sold.
 */

export type BuddyTier = 'free' | 'premium'

export interface BuddyLimits {
  tier: BuddyTier
  /** Live pairs allowed at once. `null` means no ceiling. */
  activeBuddies: number | null
  /** Requests that may sit unanswered at once. */
  pendingRequests: number
  /** Whether the extra discovery filters are available. */
  advancedFilters: boolean
}

/** What an ungated account gets, where the honest answer is "no ceiling". */
const UNGATED_PENDING = 25

/**
 * How many outstanding requests a given pair allowance earns.
 *
 * Deliberately derived rather than sold. A ceiling on unanswered requests is
 * an anti-abuse measure -- it is what stops the feature becoming a way to
 * message strangers in bulk -- not a quantity anybody should be able to buy
 * more of. Five per allowed pair, with a floor of five so even the smallest
 * plan can still ask around.
 */
function pendingFor(activeBuddies: number | null): number {
  if (activeBuddies === null) return UNGATED_PENDING
  return Math.max(5, activeBuddies * 5)
}

/**
 * Whether a count has reached its ceiling.
 *
 * Re-exported, not defined here any more. It moved to `billing/gates` when
 * community creation needed the same comparison: a helper that guards every
 * nullable ceiling should not live inside the one feature that happened to
 * need it first. Re-exported rather than moved outright so the buddy call
 * sites, which read perfectly well as they are, did not all have to change to
 * prove the point.
 */
export { atCapacity } from './billing/gates.js'

/** How a ceiling reads in a refusal. */
export function describeLimit(limit: number | null): string {
  return limit === null ? 'no limit' : String(limit)
}

/**
 * The limits for one account.
 *
 * Takes the user rather than an id so the caller passes what it already has,
 * and the id separately because entitlements are keyed on the subject.
 * Administrators are given no ceiling -- not as a perk, but so that anyone
 * moderating the feature can actually reach the pairs they moderate.
 */
export async function limitsFor(
  user: { role?: string } | null | undefined,
  userId?: string,
): Promise<BuddyLimits> {
  // `admin` is the only elevated role the User model defines.
  if (user?.role === 'admin') {
    return {
      tier: 'premium',
      activeBuddies: null,
      pendingRequests: UNGATED_PENDING,
      advancedFilters: true,
    }
  }

  if (!userId) {
    /*
      No id to ask about. Falls back to the tightest reading rather than the
      most generous: a caller we cannot identify should never be handed an
      unlimited allowance by an accident of plumbing.
    */
    return { tier: 'free', activeBuddies: 1, pendingRequests: 5, advancedFilters: false }
  }

  const context = { subjectType: 'user' as const, subject: userId }

  const [activeBuddies, advancedFilters] = await Promise.all([
    allowanceFor(context, 'buddies.extraActivePairs'),
    may(context, 'buddies.advancedFilters'),
  ])

  return {
    /*
      `tier` is a label for the client, not a decision. Anything above the
      single free pair -- or no ceiling at all -- reads as premium, which is
      what a screen needs in order to decide whether to offer an upgrade.
      Nothing on the server branches on it.
    */
    tier: activeBuddies === null || activeBuddies > 1 ? 'premium' : 'free',
    activeBuddies,
    pendingRequests: pendingFor(activeBuddies),
    advancedFilters,
  }
}
