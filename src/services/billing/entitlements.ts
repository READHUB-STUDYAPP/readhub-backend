import type { Types } from 'mongoose'

import FeatureSetting, {
  FEATURE_AUDIENCE,
  FEATURE_KEYS,
  FEATURE_KIND,
  type FeatureKey,
} from '../../models/feature.js'
import Plan, { allowanceOf, audienceFor, type PlanAudience } from '../../models/plan.js'
import Subscription, { type SubscriptionStatus } from '../../models/subscription.js'

/**
 * Whether somebody may use a feature, and how much of it.
 *
 * Three questions, in this order, and the order is the whole design:
 *
 *   1. Is this feature gated at all? An administrator decides that. Until they
 *      do, the answer is "no ceiling" and everybody keeps what they have.
 *   2. If it is gated, does this subject hold a live subscription whose plan
 *      lists it? Then that plan's number wins.
 *   3. Otherwise the free plan for their audience decides.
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

/** Just the shape these reads need, so a lean document types cleanly. */
type EntitlementRows = { entitlements?: { feature: FeatureKey; limit: number | null }[] } | null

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

/** The plan a subject is live on, or null. */
async function livePlanFor(context: EntitlementContext): Promise<EntitlementRows> {
  const subscription = await Subscription.findOne({
    subjectType: context.subjectType,
    subject: context.subject,
    ...liveNow(),
  })
    .select('plan')
    .lean()

  if (!subscription) return null
  return (await Plan.findById(subscription.plan).select('entitlements').lean()) as EntitlementRows
}

/**
 * The free tier for one audience, cached briefly.
 *
 * Every gated check reads it, including inside loops, and it changes when an
 * administrator edits the free plan -- roughly never, and never urgently. A
 * ten-second window means a raised limit reaches people almost immediately
 * without putting a database round trip behind every permission check in the
 * app. `forgetFreePlans` closes even that gap when the panel writes.
 */
const freePlanCache = new Map<PlanAudience, { at: number; value: EntitlementRows }>()
const FREE_PLAN_TTL_MS = 10_000

async function freePlanFor(audience: PlanAudience): Promise<EntitlementRows> {
  const hit = freePlanCache.get(audience)
  if (hit && Date.now() - hit.at < FREE_PLAN_TTL_MS) return hit.value

  const plan = (await Plan.findOne({ audience, kind: 'free' })
    .select('entitlements')
    .lean()) as EntitlementRows

  freePlanCache.set(audience, { at: Date.now(), value: plan })
  return plan
}

/** Drops the cache, so an administrator's edit is visible immediately. */
export function forgetFreePlans(): void {
  freePlanCache.clear()
}

/** The features one subject's live plan includes. Empty when unsubscribed. */
export async function subscribedFeatures(context: EntitlementContext): Promise<Set<FeatureKey>> {
  const plan = await livePlanFor(context)
  return new Set((plan?.entitlements ?? []).map((row) => row.feature))
}

/**
 * How much of one feature a subject may use. `null` means no ceiling.
 *
 * A plan's number wins even when it is *smaller* than the free tier. An
 * administrator who builds that plan has said what they meant, and silently
 * rounding somebody up to the free allowance would sell one thing and deliver
 * another.
 *
 * Returns 0, never a negative. 0 means "gated, and you have none" -- which
 * every caller can compare against a count without special-casing.
 */
export async function allowanceFor(
  context: EntitlementContext,
  feature: FeatureKey,
): Promise<number | null> {
  const gated = await gatedFeatures()
  if (!gated.has(feature)) return null

  const plan = await livePlanFor(context)
  if (plan) {
    const paid = allowanceOf(plan.entitlements, feature)
    // undefined means this plan does not sell it; fall through to the free tier.
    if (paid !== undefined) return paid
  }

  const free = await freePlanFor(audienceFor(context.subjectType))

  /*
    No free plan row at all -- a fresh database before the seed has run, or a
    seed that failed. "Everybody has it" is the safe end of that failure: the
    alternative is an outage that looks, to every free user, exactly like their
    features being taken away, which is the one outcome this system must never
    produce by accident.
  */
  if (!free) return null

  const allowed = allowanceOf(free.entitlements, feature)
  return allowed === undefined ? 0 : allowed
}

/**
 * Every feature's allowance in one pass.
 *
 * The per-feature path would re-read the gate set and both plans for each of
 * the six keys. This reads each once, which matters because the client asks
 * for all of them on every app open.
 */
export async function allowancesFor(
  context: EntitlementContext,
): Promise<Record<FeatureKey, number | null>> {
  const [gated, plan, free] = await Promise.all([
    gatedFeatures(),
    livePlanFor(context),
    freePlanFor(audienceFor(context.subjectType)),
  ])

  const answer = {} as Record<FeatureKey, number | null>
  for (const key of FEATURE_KEYS) {
    if (!gated.has(key)) {
      answer[key] = null
      continue
    }

    const paid = allowanceOf(plan?.entitlements, key)
    if (paid !== undefined) {
      answer[key] = paid
      continue
    }

    // Same reasoning as allowanceFor: a missing free plan must not read as
    // "everything has been taken away".
    if (!free) {
      answer[key] = null
      continue
    }

    const allowed = allowanceOf(free.entitlements, key)
    answer[key] = allowed === undefined ? 0 : allowed
  }
  return answer
}

/**
 * The answer for every feature at once, as booleans.
 *
 * Kept for callers that only need to know whether a thing is reachable -- the
 * client's feature flags, chiefly. Anything enforcing a count wants
 * `allowancesFor` instead.
 */
export async function entitlementsFor(
  context: EntitlementContext,
): Promise<Partial<Record<FeatureKey, boolean>>> {
  const limits = await allowancesFor(context)
  const audience = audienceFor(context.subjectType)

  const answer: Partial<Record<FeatureKey, boolean>> = {}
  for (const key of FEATURE_KEYS) {
    /*
      Only the keys that belong to this subject.

      Every key used to be answered for everybody, which was harmless while
      only readers asked. A community now asks too, and four of the seven are
      a reader's -- so the answer claimed a community had offline downloads
      and did not have advanced buddy matching, which are not statements about
      a community at all. A false claim is worse than a missing key: a client
      can see a key is absent, and cannot see that a `false` is meaningless.
    */
    if (FEATURE_AUDIENCE[key] !== audience) continue

    const limit = limits[key]
    /*
      The same question `may` asks, including the part that makes it generous.

      `may` returns true for a gated switch that no plan on sale includes,
      because that is a removal rather than a paywall. Reading the allowance
      alone skips that, so this map said `false` for a feature the server was
      still granting -- and a client that hides a control on this boolean
      would have taken away something nobody had decided to charge for. The
      map and the gate have to answer alike or one of them is lying.
    */
    answer[key] =
      FEATURE_KIND[key] === 'switch' ? await may(context, key) : limit === null || limit > 0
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
  /*
    A reader's limits. A community does not keep books on a phone.

    Answering this for a community was harmless only by accident: offline
    downloads ship ungated, so it came back `null`. The day somebody gates it,
    every community answer would have said `offlineBooks: 0` -- and this is by
    its own description a number the client is trusted to honour, so a client
    reading the community's answer would stop letting anybody download
    anything. Loaded guns are worth unloading before they are pointed.
  */
  if (context.subjectType !== 'user') return { offlineBooks: null }

  // null means no ceiling, which is also what an ungated feature returns.
  return { offlineBooks: await allowanceFor(context, 'reader.offlineDownloads') }
}

/**
 * One feature, for a guard at the top of a controller.
 *
 * True when there is any allowance at all. For a switch that is the whole
 * question; for an amount it means "may use this, up to a number" -- so a
 * caller enforcing a count wants `allowanceFor`, not this. Keeping both means
 * the switch call sites stay one line and the counting ones stay honest.
 */
export async function may(context: EntitlementContext, feature: FeatureKey): Promise<boolean> {
  const limit = await allowanceFor(context, feature)
  if (limit === null || limit > 0) return true

  /*
    About to say no. One more question first: is there anything to buy?

    A switch is gated or it is not, and the free plan never lists one -- so
    the moment a key is gated, every free account loses it. That is the
    intended shape when a plan sells it. When no plan does, it is not a
    paywall at all, it is a removal: the client shows an upgrade prompt, the
    reader taps through to the plans, and nothing there lifts what they just
    lost.

    `buddies.advancedFilters` is the live example. It has been seeded gated
    since the payment system arrived -- a record of a restriction that
    predates it -- so it never passed `adminSetFeatureGate`, which is the one
    place that asks this question. Nobody ever decided it; a boot script did.

    So the answer is generous rather than wrong, which is the direction every
    other failure in this layer falls. Enforcement still lands quietly, and
    starts biting the day somebody puts the feature on a plan -- by which
    time the prompt has somewhere to send people.
  */
  const sellable = await Plan.countDocuments({
    active: true,
    kind: { $ne: 'free' },
    audience: FEATURE_AUDIENCE[feature],
    'entitlements.feature': feature,
    flwPlanId: { $exists: true },
  })
  return sellable === 0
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

  if (!subscription) {
    /*
      Not subscribed covers two different situations, and a billing screen has
      to tell them apart: somebody who never paid is being offered a plan,
      somebody whose plan lapsed is being asked to renew something they had.
      The second needs to be told their work is held, not gone.
    */
    const ever = await Subscription.exists({
      subjectType: context.subjectType,
      subject: context.subject,
    })
    return { subscribed: false as const, standing: ever ? ('lapsed' as const) : ('none' as const) }
  }

  const plan = await Plan.findById(subscription.plan)
    .select('name interval amountMinor currency entitlements')
    .lean()

  return {
    subscribed: true as const,
    standing: 'live' as const,
    status: subscription.status,
    /*
      The id, not just the name.

      A client deciding which plan somebody is already on had only `planName`
      to compare against, and `name` carries no unique index -- the same
      product ships at several intervals, so "Premium" monthly and "Premium"
      yearly collide. A reader on the monthly one then found the yearly card
      marked as theirs and could not upgrade, and a renamed plan made their
      own plan look purchasable again.
    */
    planId: plan?._id ? String(plan._id) : undefined,
    planName: plan?.name,
    interval: plan?.interval,
    amountMinor: plan?.amountMinor,
    currency: plan?.currency,
    entitlements: plan?.entitlements ?? [],
    currentPeriodEnd: subscription.currentPeriodEnd,
    // Present only while a renewal is outstanding, which is when it matters.
    graceUntil: subscription.graceUntil,
    cancelling: subscription.status === 'cancelling',
  }
}
