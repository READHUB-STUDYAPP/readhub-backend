import mongoose, { Schema, Document, Model, Types } from 'mongoose'

/**
 * One switch that stops new money.
 *
 * For the morning when the provider is misbehaving, a price is wrong, or
 * something about a launch looks off and the answer needs to be "stop" rather
 * than "wait for a deploy". Turning it off is the fastest safe action
 * available, and it should not require an engineer.
 *
 * It stops *new* charges only. Existing subscribers keep the access they have
 * already paid for, and the reconciliation sweep keeps running so a payment
 * taken moments before the switch flipped is still honoured. Cancelling
 * stays available throughout, because the one thing worse than not being able
 * to pay is not being able to stop paying.
 *
 * A single document, found by a fixed key. A collection with one row in it is
 * simpler to reason about than a config file nobody can change at 2am.
 */

export const BILLING_SWITCH_KEY = 'billing'

export interface IBillingSwitch extends Document {
  key: string
  /** False stops new checkouts. Existing subscriptions are untouched. */
  acceptingPayments: boolean
  /** Shown to anyone who tries to pay while it is off. */
  message?: string
  changedBy?: Types.ObjectId
  changedAt: Date
}

const billingSwitchSchema = new Schema<IBillingSwitch>(
  {
    key: { type: String, required: true, unique: true, default: BILLING_SWITCH_KEY },
    acceptingPayments: { type: Boolean, required: true, default: true },
    message: { type: String, maxlength: 300 },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    changedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
)

const BillingSwitch: Model<IBillingSwitch> = mongoose.model<IBillingSwitch>(
  'BillingSwitch',
  billingSwitchSchema,
)

/**
 * Whether new payments may be taken.
 *
 * Absent means on. A payment system that refuses everything because nobody
 * has created its configuration row yet would be a strange way to launch.
 */
export async function acceptingPayments(): Promise<{ on: boolean; message?: string }> {
  const row = await BillingSwitch.findOne({ key: BILLING_SWITCH_KEY }).lean()
  if (!row) return { on: true }
  return { on: row.acceptingPayments, message: row.message }
}

export default BillingSwitch
