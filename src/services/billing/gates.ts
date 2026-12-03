import type { Response } from 'express'

import { type FeatureKey } from '../../models/feature.js'
import { allowanceFor, may } from './entitlements.js'

/**
 * Passing a gated feature, and refusing when it is not passed.
 *
 * The free allowances used to live here as three constants. They are rows on a
 * seeded free plan now (`seedFreePlans`), so raising the free group count is a
 * panel edit rather than a code change, a review and a deploy -- and so that
 * exactly one thing in the system answers "what does this subject get?".
 *
 * Three of the six features are enforced on the server, at the point the thing
 * is created. `reader.offlineDownloads` is not, and is marked so wherever it
 * appears: a limit on how many files sit on somebody's phone cannot be
 * enforced from here, because the phone is where the files are. It is
 * declared, the client honours it, and pretending otherwise would be the kind
 * of security that only works against people who were not trying.
 */

export interface GateContext {
  subjectType: 'user' | 'community'
  subject: string
}

/**
 * Whether this subject may pass a gated feature at all.
 *
 * `may` answers true when the feature is not gated, which is the state
 * everything ships in -- so adding a call to this changes nothing until an
 * administrator turns the gate on. That ordering is deliberate: the
 * enforcement lands first and quietly, and the decision to charge for it
 * happens later, in the panel, by a person.
 *
 * For a feature that carries an amount, this only says whether the subject has
 * any allowance at all. Use `ceilingFor` to get the number.
 */
export async function allowed(context: GateContext, feature: FeatureKey): Promise<boolean> {
  return may(context, feature)
}

/**
 * How many of a thing this subject may have. `null` means no ceiling.
 *
 * Checked at creation only, never swept over what already exists. Somebody who
 * downgrades from a plan allowing twelve groups to one allowing ten keeps all
 * twelve -- they simply cannot make a thirteenth until they are back under.
 * Hiding or deleting the excess would be a billing event destroying something
 * a person made, which no price change is worth.
 */
export async function ceilingFor(
  context: GateContext,
  feature: FeatureKey,
): Promise<number | null> {
  return allowanceFor(context, feature)
}

/**
 * Whether a count has reached a ceiling that may be `null`.
 *
 * Lives here, beside `ceilingFor`, because it exists only to stop a call site
 * writing `count >= limit` itself. With `limit` nullable that comparison is a
 * live trap: `5 >= null` coerces to `5 >= 0` and quietly refuses everybody on
 * an *unlimited* plan -- a paying customer locked out by the very field that
 * was supposed to free them. It was written for Reading Buddy and kept in
 * that feature's module, where the next caller to need a ceiling did not find
 * it; the second caller is why it moved.
 */
export function atCapacity(count: number, limit: number | null): boolean {
  if (limit === null) return false
  return count >= limit
}

/**
 * The refusal, in one shape.
 *
 * 402 rather than 403. The caller is not forbidden -- they are a payment away,
 * and the client needs to tell those two apart to know whether to show a
 * locked door or an upgrade. `feature` is included so the client can offer the
 * right plan rather than a generic one, and `limit` so it can say what the
 * ceiling actually was instead of "you have reached your limit".
 */
export function refusePayment(
  res: Response,
  feature: FeatureKey,
  message: string,
  limit?: number | null,
  /**
   * What the ceiling was weighed against, when that is not the caller.
   *
   * `feature` alone tells a client which plan to offer. It does not tell it
   * who to offer the plan TO, and for the community features that is a
   * different party entirely: `communities.unlimitedGroups` is weighed
   * against the community, and only its owner can buy anything that lifts it.
   * Without this the client had to guess, and the honest guess was `/plans`,
   * which sells the reader a plan that changes nothing about the community
   * they were just refused in.
   *
   * Omitted for the ordinary case, where the subject is the caller and saying
   * so adds nothing.
   */
  subject?: { type: 'community'; id: string },
): Response {
  return res.status(402).json({
    message,
    feature,
    upgradeRequired: true,
    ...(limit === undefined ? {} : { limit }),
    ...(subject ? { subjectType: subject.type, subjectId: String(subject.id) } : {}),
  })
}
