import FeatureSetting, { type FeatureKey } from '../../models/feature.js'

/**
 * The restrictions that already existed before there was a payment system.
 *
 * Every feature key defaults to ungated, which is the right default: adding a
 * key to the catalogue must never quietly take something away from people who
 * had it. But two of these keys describe limits Reading Buddy has enforced
 * since long before any of this existed -- a free reader has always had one
 * active buddy and no advanced filters.
 *
 * If those arrived ungated, the day the entitlement layer started deciding
 * buddy limits would be the day every free account silently got ten buddies.
 * So they are seeded as gated: not a new paywall, a record of the one that was
 * always there.
 *
 * Seeded only when absent. An administrator who decides to give advanced
 * filters away must not find the setting back the next time the server starts.
 */
const ALREADY_RESTRICTED: FeatureKey[] = ['buddies.extraActivePairs', 'buddies.advancedFilters']

export async function seedLegacyGates(): Promise<void> {
  try {
    const result = await FeatureSetting.bulkWrite(
      ALREADY_RESTRICTED.map((key) => ({
        updateOne: {
          filter: { key },
          // $setOnInsert only: an existing row, whatever it says, is somebody's
          // decision and is left exactly as they left it.
          update: { $setOnInsert: { key, gated: true } },
          upsert: true,
        },
      })),
    )

    if (result.upsertedCount) {
      console.log('[billing] recorded the pre-existing free-tier limits', {
        gated: result.upsertedCount,
      })
    }
  } catch (error) {
    // Not fatal to boot. Worst case the limits read as ungated until this
    // succeeds, which is generous rather than wrong.
    console.error('[billing] could not seed the pre-existing gates', error)
  }
}
