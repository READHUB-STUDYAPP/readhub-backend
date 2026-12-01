import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import { type CurrencyCode, SUPPORTED_CURRENCIES } from './money.js'
import { FEATURE_KEYS, type FeatureKey } from './feature.js'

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
  /** What a subscriber on this plan may reach. */
  features: FeatureKey[]
  /**
   * The payment plan id at Flutterwave. Absent until it has been created
   * there, which is what keeps a half-made plan from being sold.
   */
  flwPlanId?: string
  /** Visible to buyers. An archived plan keeps serving its subscribers. */
  active: boolean
  archivedAt?: Date
  createdBy: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const planSchema = new Schema<IPlan>(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    description: { type: String, trim: true, maxlength: 400 },
    audience: { type: String, required: true, enum: ['reader', 'community'] },
    interval: { type: String, required: true, enum: ['monthly', 'quarterly', 'yearly'] },
    // Integer minor units. A price of zero is not a plan; use feature gating.
    amountMinor: { type: Number, required: true, min: 1 },
    currency: { type: String, required: true, enum: SUPPORTED_CURRENCIES },
    features: [{ type: String, enum: FEATURE_KEYS as unknown as string[] }],
    flwPlanId: { type: String, index: true },
    active: { type: Boolean, default: true },
    archivedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true },
)

// The buyer-facing list: active plans for one audience, cheapest first.
planSchema.index({ audience: 1, active: 1, amountMinor: 1 })

const Plan: Model<IPlan> = mongoose.model<IPlan>('Plan', planSchema)

export default Plan
