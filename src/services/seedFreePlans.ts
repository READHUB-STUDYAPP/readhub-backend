import Plan, { type PlanAudience, type PlanEntitlement } from '../models/plan.js'
import { FEATURE_KIND, type FeatureKey } from '../models/feature.js'
import { forgetFreePlans } from './billing/entitlements.js'

/**
 * Turns the free tier from three constants into two editable rows.
 *
 * Before this, what a free account got lived in `gates.ts` as
 * FREE_GROUPS_PER_COMMUNITY, FREE_STATS_DAYS and FREE_OFFLINE_BOOKS. Raising
 * the free group count from three to five was a code change, a review, a
 * merge and a deploy -- for a number whose whole purpose is to be tuned while
 * watching how people respond to it.
 *
 * Two jobs here, both of which only ever fill a blank:
 *
 *   `migratePlanEntitlements` gives existing paid plans the new shape. Before
 *   limits, a plan either included a feature or did not, and including it
 *   meant no ceiling -- so every migrated row gets `limit: null`. That is not
 *   a guess about what was meant; it is precisely what the old code did, and
 *   it means nobody's access changes on the deploy that ships this.
 *
 *   `seedFreePlans` creates the free plan for each audience, carrying exactly
 *   the numbers the constants held. Same reasoning: the free tier on the day
 *   after this deploy is the free tier on the day before it.
 *
 * Both run on every boot and neither overwrites a decision a person has made.
 * An administrator who raises the free group count to five does not find it
 * back at three after a restart -- which is the difference between a migration
 * and a policy that reasserts itself every time the process cycles.
 */

/**
 * The free tier as it stood when it lived in code.
 *
 * Kept here, named, rather than inlined into the seed: this is a historical
 * record of what free meant before anyone could edit it, and the numbers would
 * otherwise be unrecoverable once the first administrator changes one.
 */
const LEGACY_FREE: Record<PlanAudience, PlanEntitlement[]> = {
  /*
    `buddies.extraActivePairs` at 1 is the old FREE_LIMITS.activeBuddies: one
    buddy is the relationship the MVP was testing. `reader.offlineDownloads`
    at 3 is FREE_OFFLINE_BOOKS.

    The two switches are absent, which means off -- matching the old code,
    where a free account got neither advanced filters nor lifetime statistics.
  */
  reader: [
    { feature: 'buddies.extraActivePairs', limit: 1 },
    { feature: 'reader.offlineDownloads', limit: 3 },
    /*
      `communities.create` has no legacy value: creating communities was never
      limited, so there is no old number to preserve. One is the figure that
      keeps the feature recognisable for nothing -- somebody can run their own
      reading community, and join as many of other people's as they like --
      while leaving a second one worth paying for. Editable in the panel like
      every other number here, which is the whole point of the file.

      Worth checking against real data before anybody gates this.
      `scripts/backfillCommunities.ts` created a community per reading group
      during the migration, so a reader who ran four groups has four
      communities to their name today without ever having decided to start
      one. Gating at 1 would meet them with a refusal for something they did
      not do. The number is a panel edit, not a deploy -- but it is a decision
      somebody has to make with the counts in front of them.
    */
    { feature: 'communities.create', limit: 1 },
  ],

  // FREE_GROUPS_PER_COMMUNITY. Custom covers were never free.
  community: [{ feature: 'communities.unlimitedGroups', limit: 3 }],
}

/**
 * What a *paid* plan granted before limits existed.
 *
 * Not `null` across the board, which was the first guess and was wrong. For
 * groups and offline downloads, including the feature really did mean no
 * ceiling -- the old code checked `may()` and then imposed nothing. For
 * buddies it did not: `may()` true routed through `buddyLimits` to a PREMIUM
 * constant of ten. Migrating that to unlimited would quietly hand every
 * existing subscriber more than they were sold, and leave an administrator
 * reading "no limit" on a plan that never meant it.
 *
 * Caught on staging by asking a subscribed reader what their limits actually
 * were, which is the only question that would have exposed it.
 */
const LEGACY_PAID: Partial<Record<FeatureKey, number | null>> = {
  'buddies.extraActivePairs': 10,
}

const AUDIENCES: PlanAudience[] = ['reader', 'community']

/** Names shown in the panel. An administrator has to recognise these rows. */
const FREE_PLAN_NAMES: Record<PlanAudience, string> = {
  reader: 'Free',
  community: 'Free community',
}

/**
 * Gives pre-limit plans the new shape, preserving exactly what they granted.
 *
 * Only ever fills a plan whose `entitlements` is empty. A plan an
 * administrator has already given limits to is never touched, so this is safe
 * to leave running on every boot forever.
 */
export async function migratePlanEntitlements(): Promise<void> {
  try {
    /*
      Give pre-existing plans a `kind`.

      Mongoose applies a schema default when a document is created, never to
      rows already in the collection -- so every plan that predates this field
      has `kind: undefined`, not `'paid'`. Harmless in the checks written as
      `kind === 'free'`, and not harmless at all in the one written as
      `kind: 'paid'`: the gating guard counts sellable plans that way, so
      gating a feature would be refused with "no plan on sale includes this"
      while a plan selling it sat right there.

      Caught on staging by reading what the API actually returned. A deploy
      that goes green proves the code shipped, not that the data matches it.
    */
    const typed = await Plan.updateMany(
      { kind: { $exists: false } },
      { $set: { kind: 'paid' } },
    )
    if (typed.modifiedCount) {
      console.log('[billing] typed pre-existing plans as paid', { count: typed.modifiedCount })
    }

    const stale = await Plan.find({
      $or: [{ entitlements: { $exists: false } }, { entitlements: { $size: 0 } }],
      features: { $exists: true, $ne: [] },
    })
      .select('name features entitlements')
      .lean()

    if (stale.length === 0) return

    for (const plan of stale) {
      const entitlements = ((plan.features ?? []) as FeatureKey[])
        // A key that has since been removed from the catalogue would fail the
        // enum on save and take the whole migration down with it.
        .filter((feature) => feature in FEATURE_KIND)
        .map((feature) => ({
          feature,
          /*
            What this feature actually granted on a paid plan before limits.
            Usually no ceiling; see LEGACY_PAID for the one that was not.
          */
          limit: LEGACY_PAID[feature] ?? null,
        }))

      await Plan.updateOne({ _id: plan._id }, { $set: { entitlements } })
    }

    console.log('[billing] gave pre-limit plans their entitlements', { count: stale.length })
  } catch (error) {
    /*
      Not fatal to boot, and the failure is survivable in the right direction:
      a plan left without entitlements grants nothing extra, so its subscribers
      fall back to the free tier rather than silently gaining everything.
      Loud, because somebody is paying for those plans.
    */
    console.error('[billing] could not migrate plan entitlements', error)
  }
}

/**
 * Gives an existing free plan a key it has never heard of.
 *
 * `seedFreePlans` only ever creates, never updates -- correctly, because the
 * numbers on a free plan are an administrator's to set. But a key added to
 * the catalogue after an installation is running leaves that plan with no row
 * for it, and for an amount feature no row means ZERO. Gating
 * `communities.create` against such a plan would not price communities; it
 * would stop every free reader creating one, which is not a paywall, it is a
 * broken button.
 *
 * So a key absent from a free plan is filled with the default above. Only a
 * key that is absent: a limit somebody has set is never touched, and that
 * includes a limit of `0`. Setting it to zero is how an administrator says
 * "none of this is free", and it survives every reboot -- removing the row
 * is not that statement, which is why removal is the one thing this undoes.
 */
async function backfillFreePlanKeys(): Promise<void> {
  for (const audience of AUDIENCES) {
    const plan = await Plan.findOne({ audience, kind: 'free' }).select('entitlements').lean()
    if (!plan) continue

    const present = new Set((plan.entitlements ?? []).map((entry) => entry.feature))
    const missing = LEGACY_FREE[audience].filter((entry) => !present.has(entry.feature))
    if (missing.length === 0) continue

    /*
      One update per key, and each one re-asks the question it was given an
      answer to a moment ago.

      Reading the plan and then pushing everything missing is a race two app
      instances lose together: on a rolling deploy both read the plan before
      either writes, both find the key absent, and both push it. Nothing
      alerts -- `allowanceOf` uses `.find()`, so enforcement still looks
      right -- but `parseEntitlements` refuses a repeated key, so the free
      plan can no longer be saved from the panel, and a free plan cannot be
      archived either. Recovery would be a hand edit in the database.

      The `$ne` filter makes the write itself decide. Whichever instance
      arrives second matches nothing and changes nothing, which is what the
      create path ten lines up achieves with a unique index.
    */
    const added: string[] = []
    for (const entry of missing) {
      const result = await Plan.updateOne(
        { _id: plan._id, 'entitlements.feature': { $ne: entry.feature } },
        { $push: { entitlements: entry } },
      )
      if (result.modifiedCount) added.push(`${entry.feature}=${entry.limit}`)
    }

    if (added.length) console.log('[billing] gave the free plan its new keys', { audience, added })
  }
}

/**
 * Creates the free plan for each audience if it is missing.
 *
 * Never updates an existing one. The unique partial index on
 * `{audience, kind: 'free'}` is the real guarantee -- two boots racing on a
 * cold start both see nothing and both insert, and exactly one wins.
 */
export async function seedFreePlans(): Promise<void> {
  try {
    for (const audience of AUDIENCES) {
      const existing = await Plan.exists({ audience, kind: 'free' })
      if (existing) continue

      try {
        await Plan.create({
          name: FREE_PLAN_NAMES[audience],
          description: 'What an account gets without a subscription.',
          audience,
          kind: 'free',
          // Required by the schema and meaningless here: a free plan is never
          // sold, never sent to Flutterwave, and never renews.
          interval: 'monthly',
          amountMinor: 0,
          currency: 'NGN',
          entitlements: LEGACY_FREE[audience],
          active: true,
        })
        console.log('[billing] created the free plan', { audience })
      } catch (error) {
        // The other boot won the race. Nothing to do, and nothing wrong.
        if ((error as { code?: number })?.code === 11000) continue
        throw error
      }
    }

    /*
      After the creates, so a plan made a moment ago is not walked again, and
      inside the same try: a failure here is the same kind of failure as a
      failed seed and wants the same loud, non-fatal treatment.
    */
    await backfillFreePlanKeys()

    forgetFreePlans()
  } catch (error) {
    /*
      Loud, but not fatal. `allowanceFor` treats a missing free plan as "no
      ceiling" rather than "nothing allowed", so a failed seed shows up as
      limits not being enforced -- never as every free user suddenly losing
      features they had yesterday.
    */
    console.error('[billing] could not seed the free plans', error)
  }
}
