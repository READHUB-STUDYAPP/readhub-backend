import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import { type CurrencyCode, SUPPORTED_CURRENCIES } from './money.js'

/**
 * One attempt to take a payment, and the only thing that may grant access.
 *
 * `txRef` is ours and is what every later conversation with Flutterwave is
 * keyed on -- the checkout, the webhook, the verification, the reconciliation
 * sweep. It is unique, so a duplicate can fail in the database rather than in
 * application logic that somebody has to remember to write.
 *
 * The status only ever moves forward: pending to one of the settled states,
 * and never back. Webhooks arrive out of order, arrive twice, and arrive after
 * the sweep has already verified the same transaction; a monotonic status means
 * none of that can undo a payment that has already been honoured.
 *
 * `expectedAmountMinor` is written when the intent is created and compared
 * against what the provider reports before anything is granted. Without it, a
 * reader could open a checkout for the cheapest plan, pay that, and be handed
 * the most expensive one.
 */

export type PaymentIntentStatus = 'pending' | 'successful' | 'failed' | 'abandoned'

/** Ranked so the status can only ever climb. */
export const INTENT_RANK: Record<PaymentIntentStatus, number> = {
  pending: 0,
  abandoned: 1,
  failed: 2,
  successful: 3,
}

export type PayerType = 'user' | 'community'

/**
 * What the money is for.
 *
 * A subscription renews and a book does not, and almost nothing downstream
 * should treat them alike -- so the difference is a field rather than
 * something inferred from which of `plan` and `book` happens to be filled in.
 * Inferring it would mean every reader of this row re-deriving the same
 * answer, and the first one to get it wrong settles a book purchase as a
 * subscription.
 *
 * Defaulted to `subscription`, because every row that existed before books
 * could be bought is one.
 */
export type PaymentPurpose = 'subscription' | 'book'

export interface IPaymentIntent extends Document {
  /** Ours, unique, and the key for everything that follows. */
  txRef: string
  payerType: PayerType
  /** The user or the community the subscription is for. */
  subject: Types.ObjectId
  /** Who clicked pay. For a community this is a person, not the community. */
  initiatedBy: Types.ObjectId
  purpose: PaymentPurpose
  /** The plan being subscribed to. Absent on a book purchase. */
  plan?: Types.ObjectId
  /** The book being bought. Absent on a subscription. */
  book?: Types.ObjectId
  expectedAmountMinor: number
  currency: CurrencyCode
  status: PaymentIntentStatus
  /** Flutterwave's id for the transaction, once there is one. */
  flwTransactionId?: string
  flwRef?: string
  /** What the provider actually reported, for the audit trail. */
  paidAmountMinor?: number
  paidCurrency?: string
  /** Why it failed, in the provider's words. */
  failureReason?: string
  /**
   * The hosted page Flutterwave gave us.
   *
   * Stored so a second click can be sent back to the *same* session. Asking
   * Flutterwave for another link against the same reference makes a second
   * chargeable page -- their docs require a unique reference per transaction
   * and promise no deduplication -- so the only safe reuse is the link itself.
   */
  checkoutLink?: string
  /** After this the session is treated as spent and a new one is started. */
  expiresAt: Date
  settledAt?: Date
  /** Set once access has been granted, so granting cannot happen twice. */
  entitlementGrantedAt?: Date
  createdAt: Date
  updatedAt: Date
}

const paymentIntentSchema = new Schema<IPaymentIntent>(
  {
    txRef: { type: String, required: true, unique: true },
    payerType: { type: String, required: true, enum: ['user', 'community'] },
    subject: { type: Schema.Types.ObjectId, required: true },
    initiatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    purpose: {
      type: String,
      required: true,
      enum: ['subscription', 'book'],
      default: 'subscription',
    },
    plan: { type: Schema.Types.ObjectId, ref: 'Plan' },
    book: { type: Schema.Types.ObjectId, ref: 'Book' },
    expectedAmountMinor: { type: Number, required: true, min: 1 },
    currency: { type: String, required: true, enum: SUPPORTED_CURRENCIES },
    status: {
      type: String,
      required: true,
      enum: ['pending', 'successful', 'failed', 'abandoned'],
      default: 'pending',
    },
    flwTransactionId: { type: String },
    flwRef: { type: String },
    paidAmountMinor: { type: Number },
    paidCurrency: { type: String },
    failureReason: { type: String, maxlength: 500 },
    checkoutLink: { type: String },
    expiresAt: { type: Date, required: true },
    settledAt: { type: Date },
    entitlementGrantedAt: { type: Date },
  },
  { timestamps: true },
)

/*
  Flutterwave's transaction id is unique where it exists.

  Partial, because it is absent until the provider has seen the payment, and a
  plain unique index would let exactly one intent at a time be without one.
  This is what stops the same transaction being honoured through two intents.
*/
paymentIntentSchema.index(
  { flwTransactionId: 1 },
  { unique: true, partialFilterExpression: { flwTransactionId: { $type: 'string' } } },
)

// "Is this payer already in the middle of buying this plan?" -- the question
// asked on every checkout, and the guard against a double-click charging twice.
paymentIntentSchema.index({ payerType: 1, subject: 1, plan: 1, status: 1, expiresAt: -1 })

/*
  The same guard, for a book.

  The index above has `plan` as its third key, which a book intent does not
  have -- so the reuse lookup that stops a double tap buying a book twice was
  a collection scan on every checkout. The guard against charging twice should
  not be the slowest query in the file.
*/
paymentIntentSchema.index({ purpose: 1, subject: 1, book: 1, status: 1, expiresAt: 1 })

// The reconciliation sweep: everything still pending, oldest first.
paymentIntentSchema.index({ status: 1, createdAt: 1 })

const PaymentIntent: Model<IPaymentIntent> = mongoose.model<IPaymentIntent>(
  'PaymentIntent',
  paymentIntentSchema,
)

export default PaymentIntent
