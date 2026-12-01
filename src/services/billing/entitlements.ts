import type { Types } from 'mongoose'

import FeatureSetting, { FEATURE_KEYS, type FeatureKey } from '../../models/feature.js'
import Plan from '../../models/plan.js'
import Subscription, { type SubscriptionStatus } from '../../models/subscription.js'
import { FREE_OFFLINE_BOOKS } from './gates.js'

/**
 * Whether somebody may use a feature.
 *
 * Two questions, in this order, and the order is the whole design:
 *
 *   1. Is this feature gated at all? An administrator decides that. Until they
 *      do, the answer is no and everybody keeps what they have.
 *   2. If it is gated, does this subject hold a live subscription whose plan
 *      includes it?
 *
 * The default is open. A feature that nobody has configured is free, so adding
 * a key to the catalogue never takes anything away from anyone -- the removal
 * is always a deliberate act by a person, recorded with their name against it.
 *
 * A subscription in grace still counts. Someone whose renewal failed because
 * the provider was down has not stopped being a paying customer, and finding
 * their features gone would be our outage charged to them.
 *
 * Liveness is decided from the dates, not from the status field alone. The
 * field is maintained by a background sweep, and review found that if the
 * sweep stalls -- a throw mid-batch, or an environment where it never starts
 * because the provider is unconfigured -- every expired subscription stays
 * `active` and premium becomes permanently free. The sweep is a janitor; the
 * clock is the authority.
 */

export interface EntitlementContext {
  subjectType: 'user' | 'community'
  subject: Types.ObjectId | string
}

/** Statuses that may still carry access, before the dates are consulted. */
const LIVE: SubscriptionStatus[] = ['active', 'past_due', 'cancelling']

/**
 * A subscription is live if its paid period has not ended, or if it has but
 * grace has not. Written as a query so the database does the deciding and a
 * stale status cannot grant anything on its own.
 */
function liveNow() {
  const now = new Date()
  return {
    status: { $in: LIVE },
    $or: [{ currentPeriodEnd: { $gt: now } }, { graceUntil: { $gt: now } }],
  }
}

/**
 * Which features are gated right now.
 *
 * Absence of a row means not gated, so a fresh database behaves exactly like
 * one where an administrator has explicitly turned everything off.
 */
export async function gatedFeatures(): Promise<Set<FeatureKey>> {
  const rows = await FeatureSetting.find({ gated: true }).select('key').lean()
  return new Set(rows.map((row) => row.key as FeatureKey))
}

/** The features one subject's live plan includes. Empty when unsubscribed. */
export async function subscribedFeatures(context: EntitlementContext): Promise<Set<FeatureKey>> {
  const subscription = await Subscription.findOne({
    subjectType: context.subjectType,
    subject: context.subject,
    ...liveNow(),
  })
    .select('plan')
    .lean()

  if (!subscription) return new Set()

  const plan = await Plan.findById(subscription.plan).select('features').lean()
  return new Set((plan?.features ?? []) as FeatureKey[])
}

/**
 * The answer for every feature at once.
 *
 * Built in one pass rather than a query per feature: a screen asking about six
 * of them should cost two reads, not twelve.
 */
export async function entitlementsFor(
  context: EntitlementContext,
): Promise<Record<FeatureKey, boolean>> {
  const [gated, held] = await Promise.all([gatedFeatures(), subscribedFeatures(context)])

  const answer = {} as Record<FeatureKey, boolean>
  for (const key of FEATURE_KEYS) {
    answer[key] = !gated.has(key) || held.has(key)
  }
  return answer
}

/**
 * The numbers a client needs to enforce what the server cannot.
 *
 * Offline downloads live on somebody's phone. No endpoint here can count the
 * files on a device or stop one being kept, so this limit is declared and the
 * client honours it -- worth saying plainly rather than dressing up as
 * enforcement. Everything else in this file is decided on the server.
 */
export async function clientLimitsFor(
  context: EntitlementContext,
): Promise<{ offlineBooks: number | null }> {
  const unlimited = await may(context, 'reader.offlineDownloads')
  // null means no ceiling, which is also what an ungated feature returns.
  return { offlineBooks: unlimited ? null : FREE_OFFLINE_BOOKS }
}

/** One feature, for a guard at the top of a controller. */
export async function may(context: EntitlementContext, feature: FeatureKey): Promise<boolean> {
  const gated = await gatedFeatures()
  if (!gated.has(feature)) return true

  const held = await subscribedFeatures(context)
  return held.has(feature)
}

/**
 * What a subject is paying for, if anything -- for a billing screen.
 *
 * Deliberately not the same call as the entitlement check. A screen wants to
 * say "Premium, renews on the 3rd"; a controller wants a boolean, and giving
 * it the richer thing invites it to make decisions on fields it should not be
 * reading.
 */
export async function subscriptionSummary(context: EntitlementContext) {
  const subscription = await Subscription.findOne({
    subjectType: context.subjectType,
    subject: context.subject,
    ...liveNow(),
  }).lean()

  if (!subscription) return { subscribed: false as const }

  const plan = await Plan.findById(subscription.plan)
    .select('name interval amountMinor currency features')
    .lean()

  return {
    subscribed: true as const,
    status: subscription.status,
    planName: plan?.name,
    interval: plan?.interval,
    amountMinor: plan?.amountMinor,
    currency: plan?.currency,
    currentPeriodEnd: subscription.currentPeriodEnd,
    // Present only while a renewal is outstanding, which is when it matters.
    graceUntil: subscription.graceUntil,
    cancelling: subscription.status === 'cancelling',
  }
}
