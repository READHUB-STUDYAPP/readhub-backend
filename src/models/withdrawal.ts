import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import { type CurrencyCode, SUPPORTED_CURRENCIES } from './money.js'

/**
 * An author asking for money they have earned.
 *
 * The row is the request and the record of what happened to it, never the
 * money itself. A balance is not stored anywhere -- it is computed from the
 * sales that justify it minus the withdrawals already against it, because a
 * stored balance is a number that can drift from the facts underneath it, and
 * the first time anybody notices is when an author says it is wrong and
 * nothing can be reconstructed.
 *
 * The status only moves forward, for the same reason a payment's does.
 * `requested` can become `approved` or `rejected`; `approved` can become
 * `paid` or `failed`. Nothing returns to `requested`, so a request cannot be
 * re-decided after somebody has acted on it.
 */

export type WithdrawalStatus = 'requested' | 'approved' | 'paid' | 'rejected' | 'failed'

/** Ranked so a status can only ever climb. */
export const WITHDRAWAL_RANK: Record<WithdrawalStatus, number> = {
  requested: 0,
  approved: 1,
  rejected: 2,
  failed: 2,
  paid: 3,
}

/**
 * What still counts against an author's balance.
 *
 * A request that was refused or failed releases the money back; one that is
 * waiting, approved or paid does not. Getting this set wrong in either
 * direction is a real loss: too narrow and an author can ask for the same
 * money twice, too wide and money they are owed is invisible for ever.
 */
export const HOLDS_BALANCE: WithdrawalStatus[] = ['requested', 'approved', 'paid']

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
  requestedAt: Date
  decidedAt?: Date
  decidedBy?: Types.ObjectId
  /** Required on a refusal: an author cannot answer what they are not told. */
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
    requestedAt: { type: Date, required: true, default: () => new Date() },
    decidedAt: { type: Date },
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    decisionNote: { type: String, trim: true, maxlength: 500 },
    payoutReference: { type: String, trim: true, maxlength: 120 },
  },
  { timestamps: true },
)

/*
  One request at a time per author.

  Not a rule about tidiness. Two open requests are two claims on one balance,
  and whichever is paid second is paid out of money the first already took --
  so the check has to be the database's rather than a controller's, because
  two taps on Withdraw arrive together often enough to matter.

  Partial, so an author may have any number of settled requests behind them.
*/
withdrawalSchema.index(
  { author: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ['requested', 'approved'] } } },
)

/** The queue an administrator works through, oldest first. */
withdrawalSchema.index({ status: 1, requestedAt: 1 })

const Withdrawal: Model<IWithdrawal> = mongoose.model<IWithdrawal>('Withdrawal', withdrawalSchema)

export default Withdrawal
