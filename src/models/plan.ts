import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import { type CurrencyCode, SUPPORTED_CURRENCIES } from './money.js'
import { FEATURE_KEYS, FEATURE_KIND, type FeatureKey } from './feature.js'

/**
 * A plan an administrator created, and the Flutterwave plan behind it.
 *
 * Who it is for is fixed at creation: a plan sold to a reader and a plan sold
 * to a community are different products, and letting one row mean both makes
 * every later question ("what does this subscriber get?") ambiguous.
 *
 * Prices are never edited in place. Flutterwave charges existing subscribers
 * against the plan they joined, so changing an amount here would quietly
 * change what people already pay -- somebody would be charged a price they
 * never agreed to, and the first they would know is their bank statement.
 * Instead a price change archives this plan and creates a new one: existing
 * subscribers keep what they signed up for, new ones get the new price.
 */

export type PlanAudience = 'reader' | 'community'
export type PlanInterval = 'monthly' | 'quarterly' | 'yearly'

/**
 * How many months each period covers.
 *
 * The one place that knows a quarter is three months. It is what turns a
 * linked monthly price into "what twelve months would have cost", so a
 * screen can say what the longer period saves without multiplying anything
 * itself.
 */
export const MONTHS_IN: Record<PlanInterval, number> = {
  monthly: 1,
  quarterly: 3,
  yearly: 12,
}

/**
 * The monthly plan a longer-period row belongs to, whichever field holds it.
 *
 * Written as `sameTierAs` now and as `yearlyOf` before, and a yearly plan
 * created today carries both. Reading them in one place is what keeps a
 * caller from checking only the newer field and silently losing every pairing
 * made before it existed.
 */
export function tierLinkOf(plan: {
  sameTierAs?: Types.ObjectId | null
  yearlyOf?: Types.ObjectId | null
}): Types.ObjectId | undefined {
  return plan.sameTierAs ?? plan.yearlyOf ?? undefined
}

/**
 * Paid, or the free tier.
 *
 * The free tier used to be three constants in `gates.ts`, which meant raising
 * the free group count was a code change, a review and a deploy. It is a plan
 * now -- one per audience, never sold, never sent to Flutterwave -- so that
 * exactly one thing in the system answers "what does this subject get?".
 */
export type PlanKind = 'free' | 'paid'

/**
 * One feature on a plan, and how much of it.
 *
 * `limit: null` means no ceiling. For a switch feature the limit is always
 * null and simply being listed is what turns it on, so there is never a `0`
 * sitting in the database meaning "off" -- absence means off, which is the
 * one reading that cannot be mistyped into the opposite.
 */
export interface PlanEntitlement {
  feature: FeatureKey
  limit: number | null
}

/** What Flutterwave calls these intervals. Their vocabulary, mapped once. */
export const FLW_INTERVAL: Record<PlanInterval, string> = {
  monthly: 'monthly',
  quarterly: 'quarterly',
  yearly: 'yearly',
}

export interface IPlan extends Document {
  name: string
  description?: string
  audience: PlanAudience
  interval: PlanInterval
  amountMinor: number
  currency: CurrencyCode
  kind: PlanKind
  /**
   * The plan this one replaced, when a price changed.
   *
   * A price is never edited in place -- Flutterwave charges a subscriber
   * against the plan they joined, so changing the amount would change what
   * somebody already agreed to pay. Repricing therefore archives one plan and
   * creates another, and without this field the two are unrelated rows that
   * merely share a name. With it, "what has this product cost over time?" is
   * a chain anybody can walk.
   */
  replaces?: Types.ObjectId
  /**
   * The monthly plan this is the yearly way to buy, when it is one.
   *
   * A year cannot be an option on the monthly plan, because Flutterwave bills
   * a subscription against a plan whose amount and interval are both fixed --
   * so paying yearly is a different plan, not a different choice on the same
   * one. This is what keeps the pair recognisable as one product afterwards:
   * without it the panel shows two unrelated rows that happen to share a name,
   * and a buyer is offered the same tier twice with no sign they are the same
   * thing.
   */
  yearlyOf?: Types.ObjectId
  /**
   * The monthly plan this row is the same tier as, bought over a longer period.
   *
   * The general form of `yearlyOf`, which could only ever mean a year. A tier
   * sold three ways is three rows with the same name, and without a link
   * between them a buyer is offered the same product twice with nothing to
   * say they are the same thing -- and nothing can work out what the longer
   * period saves, because it does not know which monthly price to compare
   * against.
   *
   * `yearlyOf` is still written alongside this one when a year is offered,
   * and still read as a fallback, so rows created before this field keep
   * their pairing. Read both through `tierLinkOf` rather than either
   * directly.
   */
  sameTierAs?: Types.ObjectId
  /** The discount in force when this yearly plan was made. FROZEN, like the price. */
  yearlyDiscountBps?: number
  /** What a subscriber on this plan may reach, and how much of each. */
  entitlements: PlanEntitlement[]
  /**
   * The old shape: a flat list with no amounts.
   *
   * Kept on the document so the migration that filled `entitlements` from it
   * is auditable, and never read. Removing the field would discard the only
   * record of what a plan granted before limits existed.
   *
   * @deprecated read `entitlements`
   */
  features?: FeatureKey[]
  /**
   * The payment plan id at Flutterwave. Absent until it has been created
   * there, which is what keeps a half-made plan from being sold.
   */
  flwPlanId?: string
  /** Visible to buyers. An archived plan keeps serving its subscribers. */
  active: boolean
  archivedAt?: Date
  createdBy?: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const planSchema = new Schema<IPlan>(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 400 },
    audience: { type: String, required: true, enum: ['reader', 'community'] },
    interval: { type: String, required: true, enum: ['monthly', 'quarterly', 'yearly'] },
    kind: { type: String, required: true, enum: ['free', 'paid'], default: 'paid' },
    replaces: { type: Schema.Types.ObjectId, ref: 'Plan' },
    yearlyOf: { type: Schema.Types.ObjectId, ref: 'Plan', index: true },
    sameTierAs: { type: Schema.Types.ObjectId, ref: 'Plan', index: true },
    yearlyDiscountBps: { type: Number, min: 0 },
    /*
      Integer minor units. Only the free tier may be zero, and it is zero by
      definition rather than by price -- a paid plan at zero would be sent to
      Flutterwave to charge nothing, forever.
    */
    amountMinor: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, enum: SUPPORTED_CURRENCIES },
    entitlements: {
      type: [
        {
          _id: false,
          feature: { type: String, required: true, enum: FEATURE_KEYS as unknown as string[] },
          // null is unlimited. Negative would be a ceiling nobody can satisfy.
          limit: { type: Number, default: null, min: 0 },
        },
      ],
      default: [],
    },
    features: [{ type: String, enum: FEATURE_KEYS as unknown as string[] }],
    flwPlanId: { type: String, index: true },
    active: { type: Boolean, default: true },
    archivedAt: { type: Date },
    /*
      Required on anything an administrator made, absent on the seeded free
      tier -- nobody created that one, the system did. Conditional rather than
      simply optional: a paid plan with no author would lose the only record
      of who put a price in front of customers.
    */
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required(this: IPlan) {
        return this.kind !== 'free'
      },
    },
  },
  { timestamps: true },
)

/*
  A paid plan costs something; the free tier costs nothing, by definition
  rather than by price. Written as a hook rather than a field validator
  because Mongoose runs field validators with `this` bound to either the
  document or the query, and a rule that has to read a sibling field is only
  correct in the first case.
*/
planSchema.pre('validate', function enforcePriceMatchesKind() {
  if (this.kind === 'free' && this.amountMinor !== 0) {
    throw new Error('The free plan costs nothing. Set amountMinor to 0.')
  }
  if (this.kind !== 'free' && this.amountMinor < 1) {
    throw new Error('A paid plan costs at least one minor unit.')
  }
})

// The buyer-facing list: active plans for one audience, cheapest first.
planSchema.index({ audience: 1, active: 1, amountMinor: 1 })

/*
  Exactly one free plan per audience. Two would mean the fallback depends on
  which one a query happened to reach first, and the cheapest way to find that
  out is a customer reporting the wrong limit.
*/
planSchema.index(
  { audience: 1, kind: 1 },
  { unique: true, partialFilterExpression: { kind: 'free' } },
)

/**
 * How much of one feature a set of entitlements grants.
 *
 * A free function over the array rather than a document method, because every
 * caller that matters reads plans with `.lean()` for speed -- and a method
 * that silently does not exist on the object you actually have is a worse
 * bug than no method at all.
 *
 * `undefined` means the plan does not include the feature, which the caller
 * must tell apart from `null` (included, no ceiling). Collapsing those two
 * into 0 would make "not sold here" indistinguishable from "sold, but none".
 */
export function allowanceOf(
  entitlements: PlanEntitlement[] | undefined,
  feature: FeatureKey,
): number | null | undefined {
  const row = (entitlements ?? []).find((item) => item.feature === feature)
  if (!row) return undefined
  // A switch is on or absent; a stored number on one would mean nothing.
  return FEATURE_KIND[feature] === 'switch' ? null : (row.limit ?? null)
}

const Plan: Model<IPlan> = mongoose.model<IPlan>('Plan', planSchema)

export default Plan

/**
 * Which audience's plans apply to a subject.
 *
 * One line, exported, because getting it wrong is not hypothetical: an earlier
 * version compared a plan's audience (`'reader'`) against a payer type
 * (`'user'`) and every reader plan was quietly unbuyable, since those two
 * strings are never equal. It took a real checkout to find. Two vocabularies
 * meeting in one place beats the same comparison written out at four call
 * sites, three of which will be updated when the words change.
 */
export function audienceFor(subjectType: 'user' | 'community'): PlanAudience {
  return subjectType === 'community' ? 'community' : 'reader'
}
