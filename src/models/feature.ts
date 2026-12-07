import mongoose, { Schema, Document, Model } from 'mongoose'

/**
 * What a plan can unlock, and whether it is gated at all.
 *
 * The keys are declared in code because code has to reference them -- a
 * controller asks "may this reader do X?" and X must be something the compiler
 * knows. What an administrator controls is the other half: whether a feature is
 * gated, and which plans include it.
 *
 * So a feature has two switches that are easy to confuse:
 *
 *   gated = false  everybody has it, subscription or not. This is the default,
 *                  and it is what every feature is today.
 *   gated = true   only subjects on a plan that lists it.
 *
 * Nothing becomes paid by being added here. A feature has to be gated
 * deliberately, which is what keeps "we shipped a payment system" from
 * silently meaning "we took things away from people who had them".
 */

export const FEATURE_KEYS = [
  'buddies.extraActivePairs',
  'communities.create',
  'buddies.advancedFilters',
  'communities.unlimitedGroups',
  'communities.customCover',
  'reader.offlineDownloads',
  'insights.advancedStatistics',
] as const

export type FeatureKey = (typeof FEATURE_KEYS)[number]

/**
 * Whether a key carries an amount or is simply on or off.
 *
 * Four of these read as quantities in English and three of them really are:
 * how many buddies, how many groups, how many downloaded books. A plan sets
 * the number; `null` on a plan means no ceiling.
 *
 * `insights.advancedStatistics` is deliberately NOT one of them. It sounds
 * like a quantity -- "how much history?" -- and an earlier version of this
 * file carried a FREE_STATS_DAYS constant to match. Nothing ever read it. The
 * statistics endpoint returns one week plus lifetime totals and has no
 * long-history query to shorten, so the real gate is which figures are
 * exposed, which is a switch. Declaring it an amount would put a number in the
 * admin screen that no endpoint honours, and a limit nothing enforces is worse
 * than no limit at all: somebody sets it and believes it.
 */
export const FEATURE_KIND: Record<FeatureKey, 'amount' | 'switch'> = {
  'buddies.extraActivePairs': 'amount',
  'communities.create': 'amount',
  'buddies.advancedFilters': 'switch',
  'communities.unlimitedGroups': 'amount',
  'communities.customCover': 'switch',
  'reader.offlineDownloads': 'amount',
  'insights.advancedStatistics': 'switch',
}

/**
 * Which kind of plan carries each key.
 *
 * Not decoration: enforcement decides the audience from the SUBJECT it is
 * weighing. `communities.unlimitedGroups` is checked against a community, so
 * only a community plan can lift it; `communities.create` is checked against
 * the person, so only a reader plan can -- despite both being named
 * `communities.*`, which is exactly how the two get confused.
 *
 * Without this, a guard asking "is there a plan on sale with this key?" could
 * be satisfied by a plan nobody affected can buy, and a guard asking "what
 * does a free account get?" could read the wrong free plan entirely.
 */
export const FEATURE_AUDIENCE: Record<FeatureKey, 'reader' | 'community'> = {
  'buddies.extraActivePairs': 'reader',
  'buddies.advancedFilters': 'reader',
  'communities.create': 'reader',
  'communities.unlimitedGroups': 'community',
  'communities.customCover': 'community',
  'reader.offlineDownloads': 'reader',
  'insights.advancedStatistics': 'reader',
}

/** The unit shown beside an amount in the admin screen. */
export const FEATURE_UNIT: Partial<Record<FeatureKey, string>> = {
  'buddies.extraActivePairs': 'buddies at once',
  'communities.create': 'communities run at once',
  'communities.unlimitedGroups': 'groups per community',
  'reader.offlineDownloads': 'books on the device',
}

/** What each key means, for the admin screen. Copy lives with the key. */
export const FEATURE_LABELS: Record<FeatureKey, { label: string; description: string }> = {
  'buddies.extraActivePairs': {
    label: 'Reading buddies at once',
    description: 'How many people someone may be reading alongside at the same time.',
  },
  'buddies.advancedFilters': {
    label: 'Advanced buddy matching',
    description: 'Filter suggestions by book, goal and genre.',
  },
  'communities.unlimitedGroups': {
    // The key says "unlimited" because it predates limits. Renaming it would
    // mean migrating a unique index and every stored plan for a cosmetic win,
    // so the label carries the truth and the key stays put.
    label: 'Reading groups per community',
    description: 'How many groups one community may run at the same time.',
  },
  'communities.create': {
    label: 'Communities a reader may run',
    description: 'How many communities one person may own at the same time. Joining somebody else’s is always free.',
  },
  'communities.customCover': {
    label: 'Custom community cover',
    description: 'Upload a cover image for the community.',
  },
  'reader.offlineDownloads': {
    label: 'Books kept offline',
    description: 'How many books may sit downloaded on the phone at once.',
  },
  'insights.advancedStatistics': {
    label: 'Advanced reading statistics',
    description: 'Lifetime hours read and best-ever streak, beyond the current week.',
  },
}

export interface IFeatureSetting extends Document {
  key: FeatureKey
  /** False means free to everybody. Absence of a row means the same. */
  gated: boolean
  /** Who turned it on or off, and when. Gating takes things away from people. */
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const featureSettingSchema = new Schema<IFeatureSetting>(
  {
    key: { type: String, required: true, unique: true, enum: FEATURE_KEYS as unknown as string[] },
    gated: { type: Boolean, default: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
)

const FeatureSetting: Model<IFeatureSetting> = mongoose.model<IFeatureSetting>(
  'FeatureSetting',
  featureSettingSchema,
)

export default FeatureSetting
