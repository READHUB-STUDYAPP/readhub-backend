import type { Response } from 'express'

import { type FeatureKey } from '../../models/feature.js'
import { may } from './entitlements.js'

/**
 * What a free account gets, and what a plan lifts.
 *
 * Every number here is the *free* allowance. Paid is not "a bigger number" --
 * it is the absence of one, which is why these read as ceilings rather than as
 * a tier table. A feature that is not gated has no ceiling for anyone.
 *
 * Three of the four gates below are enforced on the server, at the point the
 * thing is created. The fourth is not, and is marked so: a limit on how many
 * files sit on somebody's phone cannot be enforced from here, because the
 * phone is where the files are. It is declared, the client honours it, and
 * pretending otherwise would be the kind of security that only works against
 * people who were not trying.
 */

/** Reading groups one free community may run at a time. */
export const FREE_GROUPS_PER_COMMUNITY = 3

/** Days of reading history a free account can see. */
export const FREE_STATS_DAYS = 30

/**
 * Books a free account may keep downloaded.
 *
 * Declared, not enforced: see the note above. Sent to the client in the
 * entitlements payload so there is one number, decided here.
 */
export const FREE_OFFLINE_BOOKS = 3

export interface GateContext {
  subjectType: 'user' | 'community'
  subject: string
}

/**
 * Whether this subject may pass a gated feature.
 *
 * `may` answers true when the feature is not gated at all, which is the state
 * everything ships in -- so adding a call to this changes nothing until an
 * administrator turns the gate on. That ordering is deliberate: the
 * enforcement lands first and quietly, and the decision to charge for it
 * happens later, in the panel, by a person.
 */
export async function allowed(context: GateContext, feature: FeatureKey): Promise<boolean> {
  return may(context, feature)
}

/**
 * The refusal, in one shape.
 *
 * 402 rather than 403. The caller is not forbidden -- they are a payment away,
 * and the client needs to tell those two apart to know whether to show a
 * locked door or an upgrade. `feature` is included so the client can offer the
 * right plan rather than a generic one.
 */
export function refusePayment(
  res: Response,
  feature: FeatureKey,
  message: string,
): Response {
  return res.status(402).json({ message, feature, upgradeRequired: true })
}
