import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import type { PayerType } from './paymentIntent.js'

/**
 * What one reader or one community is currently entitled to.
 *
 * There is at most one live subscription per subject, enforced by a partial
 * unique index rather than by remembering to check: two overlapping
 * subscriptions would mean two answers to "what may they do?", and whichever
 * the code happened to read first would win.
 *
 * `graceUntil` is the important field. A renewal can fail for reasons that have
 * nothing to do with the subscriber -- Flutterwave having a bad morning, a
 * webhook lost in transit, a bank declining once and succeeding on retry.
 * Revoking access the instant a charge does not land punishes people for our
 * provider's outage, so a lapse moves into grace first and only then expires.
 */

export type SubscriptionStatus =
  /** Paid and current. */
  | 'active'
  /** A renewal has not landed. Still has access, within grace. */
  | 'past_due'
  /** Cancelled by the subscriber; runs to the end of the paid period. */
  | 'cancelling'
  /** Over. No access beyond the free tier. */
  | 'expired'

export interface ISubscription extends Document {
  subjectType: PayerType
  subject: Types.ObjectId
  plan: Types.ObjectId
  status: SubscriptionStatus
  /** Flutterwave's subscription id, once it reports one. */
  flwSubscriptionId?: string
  /** The customer email Flutterwave bills, needed to find the subscription. */
  flwCustomerEmail?: string
  /** The intent that started it. */
  originIntent: Types.ObjectId
  startedAt: Date
  /** Paid up to here. Access continues until this, then grace. */
  currentPeriodEnd: Date
  /** Access survives to here even unpaid. Absent once expired. */
  graceUntil?: Date
  /*
    The period end a renewal reminder has already gone out for.

    The marker is the date itself rather than a boolean, so it answers the
    only question that matters -- "have we warned them about THIS charge?" --
    and resets itself for the next period without anything having to clear it.
    A boolean would have to be unset on every renewal, and the renewal path
    that forgot would silence every reminder from then on.
  */
  renewalRemindedFor?: Date
  cancelledAt?: Date
  endedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const subscriptionSchema = new Schema<ISubscription>(
  {
    subjectType: { type: String, required: true, enum: ['user', 'community'] },
    subject: { type: Schema.Types.ObjectId, required: true },
    plan: { type: Schema.Types.ObjectId, ref: 'Plan', required: true },
    status: {
      type: String,
      required: true,
      enum: ['active', 'past_due', 'cancelling', 'expired'],
      default: 'active',
    },
    flwSubscriptionId: { type: String },
    flwCustomerEmail: { type: String },
    originIntent: { type: Schema.Types.ObjectId, ref: 'PaymentIntent', required: true },
    startedAt: { type: Date, required: true, default: Date.now },
    currentPeriodEnd: { type: Date, required: true },
    graceUntil: { type: Date },
    // Declared here as well as in the interface. Mongoose strips unknown paths
    // from an update without complaining, so a field that exists only in the
    // TypeScript type is a write that silently does nothing -- and here that
    // would mean reminding the same person every five minutes forever.
    renewalRemindedFor: { type: Date },
    cancelledAt: { type: Date },
    endedAt: { type: Date },
  },
  { timestamps: true },
)

/*
  One live subscription per subject.

  Partial on the statuses that still carry access, so an expired one does not
  block the subject from ever subscribing again. Unique, so a racing pair of
  webhooks cannot produce two.
*/
subscriptionSchema.index(
  { subjectType: 1, subject: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['active', 'past_due', 'cancelling'] } },
  },
)

// The sweep that moves lapsed subscriptions through grace and into expiry.
subscriptionSchema.index({ status: 1, currentPeriodEnd: 1 })

subscriptionSchema.index(
  { flwSubscriptionId: 1 },
  { partialFilterExpression: { flwSubscriptionId: { $type: 'string' } } },
)

const Subscription: Model<ISubscription> = mongoose.model<ISubscription>(
  'Subscription',
  subscriptionSchema,
)

export default Subscription
