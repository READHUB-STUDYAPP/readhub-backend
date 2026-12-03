import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import { type CurrencyCode, SUPPORTED_CURRENCIES } from './money.js'

/**
 * An author asking for money they have earned.
 *
 * The row is the request and the record of what happened to it, never the
 * money itself. A balance is not stored anywhere -- it is computed from the
 * sales that justify it minus the withdrawals against it, because a stored
 * balance can drift from the facts underneath it, and the first anyone knows
 * is an author saying the figure is wrong with nothing left to reconstruct.
 */

export type WithdrawalStatus = 'requested' | 'approved' | 'paid' | 'rejected' | 'failed'

/**
 * Which status may follow which, and nothing else.
 *
 * The first version of this file declared a rank, documented the machine in a
 * comment, and then enforced none of it -- the controller checked only that
 * the row was not already settled. So `requested` could go straight to `paid`
 * with no approval step, and worse, `approved` could go to `rejected`, which
 * released the hold on money a human may already have transferred by hand.
 *
 * Declared as a map because the question "may this become that?" should have
 * exactly one answer, in one place, that a reader can check against the
 * states they can see on screen.
 */
export const ALLOWED_NEXT: Record<WithdrawalStatus, WithdrawalStatus[]> = {
  // Nothing has been attempted, so refusing it costs nobody anything.
  requested: ['approved', 'rejected'],
  // A transfer is being made by hand. It either lands or it is unclear.
  approved: ['paid', 'failed'],
  /*
    Unclear, and that is the whole point of the state. A bank timing out does
    not mean the money stayed -- so this is NOT terminal and does NOT release
    the hold. Somebody has to look at the statement and say which it was.
  */
  failed: ['paid', 'rejected'],
  paid: [],
  rejected: [],
}

/**
 * What still counts against an author's balance.
 *
 * `failed` is in here, which is the correction that matters. It was not, and
 * that was a way to pay twice: an administrator approves, makes the transfer,
 * the bank's screen times out, they mark it failed, the hold is released, the
 * author asks again, a second administrator pays -- and the first transfer
 * settles. Nothing in the rows could afterwards say which was the duplicate.
 *
 * Only a decision somebody took deliberately -- `rejected` -- gives the money
 * back, and `rejected` can only be reached from a state where no transfer was
 * attempted or where a human has confirmed none landed.
 */
export const HOLDS_BALANCE: WithdrawalStatus[] = ['requested', 'approved', 'paid', 'failed']

/** The states that are still somebody's to act on. */
export const OPEN_STATUSES: WithdrawalStatus[] = ['requested', 'approved', 'failed']

export interface IWithdrawal extends Document {
  author: Types.ObjectId
  authorProfile: Types.ObjectId

  amountMinor: number
  currency: CurrencyCode

  /** Where it should go. Captured at request time; banks change. */
  bankName: string
  accountNumber: string
  accountName: string

  status: WithdrawalStatus
  /**
   * Present only while the request is unsettled, and the key the unique index
   * actually uses.
   *
   * A partial index on `{ author, status }` enforces one request per STATUS,
   * not one per author -- so `requested` and `approved` coexisted happily and
   * the invariant the index was written for never held. A single flag that is
   * either there or absent is one key, and `$exists` is supported by every
   * MongoDB version, which `$in` inside a partial filter is not.
   */
  openClaim?: boolean

  requestedAt: Date
  decidedAt?: Date
  decidedBy?: Types.ObjectId
  /** Required on anything but an approval: an author cannot answer silence. */
  decisionNote?: string
  /** The bank's reference once money has actually moved. */
  payoutReference?: string

  createdAt: Date
  updatedAt: Date
}

const withdrawalSchema = new Schema<IWithdrawal>(
  {
    author: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    authorProfile: { type: Schema.Types.ObjectId, ref: 'AuthorProfile', required: true },

    amountMinor: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isInteger, message: 'An amount is whole minor units' },
    },
    /*
      The currency of the sales this is drawn from, never assumed. The first
      version wrote 'NGN' unconditionally while sales carry their own, so a
      wallet could add dollars to naira and pay the total in naira.
    */
    currency: { type: String, required: true, enum: SUPPORTED_CURRENCIES },

    bankName: { type: String, required: true, trim: true, maxlength: 120 },
    accountNumber: { type: String, required: true, trim: true, maxlength: 34 },
    accountName: { type: String, required: true, trim: true, maxlength: 160 },

    status: {
      type: String,
      required: true,
      enum: ['requested', 'approved', 'paid', 'rejected', 'failed'],
      default: 'requested',
    },
    openClaim: { type: Boolean },

    requestedAt: { type: Date, required: true, default: () => new Date() },
    decidedAt: { type: Date },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decisionNote: { type: String, trim: true, maxlength: 500 },
    payoutReference: { type: String, trim: true, maxlength: 120 },
  },
  { timestamps: true },
)

/*
  One open request per author, and this time it is one key.

  Keyed on `openClaim` existing rather than on the status value, for two
  reasons. The pair `(author, status)` made two different keys out of two open
  states, so the index permitted exactly what it was written to forbid. And
  `$in` inside a partial filter needs MongoDB 6.3 -- on an older server
  `createIndex` fails asynchronously, mongoose logs it, the process carries on
  and the collection ends up with no unique index at all. `$exists` works
  everywhere, so the guarantee does not depend on which server this lands on.
*/
withdrawalSchema.index(
  { author: 1 },
  { unique: true, partialFilterExpression: { openClaim: { $exists: true } } },
)

/** The queue an administrator works through, oldest first. */
withdrawalSchema.index({ status: 1, requestedAt: 1 })

const Withdrawal: Model<IWithdrawal> = mongoose.model<IWithdrawal>('Withdrawal', withdrawalSchema)

export default Withdrawal
