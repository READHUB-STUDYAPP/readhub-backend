import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import { type CurrencyCode, SUPPORTED_CURRENCIES } from './money.js'
import type { PayerType, PaymentPurpose } from './paymentIntent.js'

/**
 * One movement of money, keyed on the provider's transaction id.
 *
 * This exists because a subscription is *many* charges over time and the first
 * version of this code modelled only the first one. Settlement looked an
 * incoming charge up by our own reference, found the intent that had already
 * been honoured, and reported it as a duplicate -- so a renewal would have been
 * silently discarded and a paying subscriber would have stopped getting
 * anything after their first month, while still being billed. That is the worst
 * shape a payment bug can take: quiet, and against the customer.
 *
 * So the intent is the *checkout* -- one person pressing pay once -- and this
 * is the money. Renewals have no intent at all; Flutterwave charges the card
 * and tells us afterwards.
 *
 * The unique index on `flwTransactionId` is the whole idempotency story. Two
 * webhooks, a webhook racing the sweep, a redelivery days later: whoever
 * inserts first wins, everybody else gets a duplicate-key error, and only the
 * winner extends the subscription.
 */

export type PaymentKind = 'initial' | 'renewal'

export interface IPayment extends Document {
  /** Flutterwave's transaction id. Unique -- this is the idempotency key. */
  flwTransactionId: string
  flwRef?: string
  /** Our reference. Absent or repeated on renewals, so never relied upon. */
  txRef?: string
  kind: PaymentKind
  subjectType: PayerType
  subject: Types.ObjectId
  /** What this paid for. See `PaymentPurpose` on the intent. */
  purpose: PaymentPurpose
  /** Absent on a book purchase. */
  plan?: Types.ObjectId
  /** Absent on a subscription. */
  book?: Types.ObjectId

  /**
   * Somebody asked for this money back.
   *
   * A flag and nothing else. Nothing in this codebase un-grants on it: the
   * copy stays in the buyer's library, the sale still records what the author
   * was owed, and the subscription keeps whatever it was given. That is a
   * deliberate choice rather than an omission -- revoking automatically means
   * a provider's retry, a partial refund or a mistaken dispute can take a
   * book off somebody's shelf, and the money has already left whatever we do.
   * A person decides, with the facts in front of them.
   */
  disputedAt?: Date
  /** What the provider called it. Their vocabulary, kept verbatim. */
  disputeKind?: string
  /** Why, as far as the provider said. */
  disputeNote?: string
  subscription?: Types.ObjectId
  /** The checkout this came from. Only ever set on an initial payment. */
  intent?: Types.ObjectId
  amountMinor: number
  currency: CurrencyCode
  customerEmail?: string
  /** What the subscription's period was extended to because of this. */
  extendedTo?: Date
  paidAt: Date
  createdAt: Date
}

const paymentSchema = new Schema<IPayment>(
  {
    flwTransactionId: { type: String, required: true, unique: true },
    flwRef: { type: String },
    txRef: { type: String, index: true },
    kind: { type: String, required: true, enum: ['initial', 'renewal'] },
    subjectType: { type: String, required: true, enum: ['user', 'community'] },
    subject: { type: Schema.Types.ObjectId, required: true },
    purpose: {
      type: String,
      required: true,
      enum: ['subscription', 'book'],
      default: 'subscription',
    },
    /*
      No longer required, and that is the one risky part of this change: a row
      with neither a plan nor a book would settle into nothing. The guards that
      stop it are at both ends -- nothing creates a payment without one, and
      `applyPayment` refuses a row whose purpose does not match what it holds.
    */
    plan: { type: Schema.Types.ObjectId, ref: 'Plan' },
    book: { type: Schema.Types.ObjectId, ref: 'Book', index: true },

    disputedAt: { type: Date, index: true },
    disputeKind: { type: String, trim: true, maxlength: 80 },
    disputeNote: { type: String, trim: true, maxlength: 500 },
    subscription: { type: Schema.Types.ObjectId, ref: 'Subscription' },
    intent: { type: Schema.Types.ObjectId, ref: 'PaymentIntent' },
    amountMinor: { type: Number, required: true, min: 1 },
    currency: { type: String, required: true, enum: SUPPORTED_CURRENCIES },
    customerEmail: { type: String },
    extendedTo: { type: Date },
    paidAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

// "What has this subscriber actually paid?" -- for support, and for a receipt.
paymentSchema.index({ subjectType: 1, subject: 1, paidAt: -1 })

const Payment: Model<IPayment> = mongoose.model<IPayment>('Payment', paymentSchema)

export default Payment
