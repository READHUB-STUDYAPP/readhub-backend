import mongoose, { Schema, Document, Model, Types } from 'mongoose'

import { type CurrencyCode, SUPPORTED_CURRENCIES } from './money.js'
import { MAX_COMMISSION_BPS } from './commissionSetting.js'

/**
 * One book, sold once, with the terms it was sold on.
 *
 * Nothing writes to this yet -- buying a book is a later phase. It exists now
 * because of the one field that cannot be added later: `commissionBps`.
 *
 * The commission rate is a setting an administrator changes. If a sale only
 * referred to that setting, then raising the rate next quarter would silently
 * restate every sale ever made: an author's earnings for March would change in
 * July because of a decision taken in July. Their statement would stop
 * matching what they were paid, and there would be no record of what the terms
 * actually were at the time. So the rate in force at the moment of sale is
 * copied onto the sale, together with the amounts it produced, and none of the
 * four is ever recomputed afterwards.
 *
 * That makes this row the answer to "what was this author owed, and why",
 * readable years later without knowing anything about today's settings.
 */

export interface IBookSale extends Document {
  book: Types.ObjectId
  /** Snapshotted: the title can be edited, a receipt cannot. */
  bookTitle: string
  authorProfile: Types.ObjectId
  /** Who gets paid. Kept beside the profile so a payout needs one lookup. */
  author: Types.ObjectId
  buyer: Types.ObjectId
  /** What the buyer paid, in minor units. Zero is a free book, legitimately. */
  priceMinor: number
  currency: CurrencyCode
  /** FROZEN at the sale. Never read from the settings row again. */
  commissionBps: number
  /** FROZEN. What ReadHub kept, in minor units. */
  commissionMinor: number
  /** FROZEN. What the author earned, in minor units. Always price - commission. */
  authorEarningsMinor: number
  /** The payment this came from, once purchases exist. */
  payment?: Types.ObjectId
  soldAt: Date
  createdAt: Date
}

const bookSaleSchema = new Schema<IBookSale>(
  {
    book: { type: Schema.Types.ObjectId, ref: 'Book', required: true, index: true },
    bookTitle: { type: String, required: true },
    authorProfile: {
      type: Schema.Types.ObjectId,
      ref: 'AuthorProfile',
      required: true,
      index: true,
    },
    author: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    buyer: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    priceMinor: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: 'A price is whole minor units' },
    },
    currency: { type: String, required: true, enum: SUPPORTED_CURRENCIES },
    commissionBps: {
      type: Number,
      required: true,
      min: 0,
      max: MAX_COMMISSION_BPS,
      validate: { validator: Number.isInteger, message: 'A rate is whole basis points' },
    },
    /*
      Whole minor units, checked the same way the price and the rate are.
      `min: 0` alone would have let the first writer of this collection store
      a fractional kobo -- a sale line nobody can reconcile against a bank
      statement, found years later with no way to tell what it should be.
    */
    commissionMinor: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: 'A commission is whole minor units' },
    },
    authorEarningsMinor: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: 'Earnings are whole minor units' },
    },
    payment: { type: Schema.Types.ObjectId, ref: 'Payment' },
    soldAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

// "What did this author earn, and over what period?" -- the statement query.
bookSaleSchema.index({ authorProfile: 1, soldAt: -1 })

/*
  The same question, keyed the way the wallet actually asks it.

  The index above is on the author's PROFILE; every wallet query matches on
  `author`, the user. So the index written for "what did this author earn"
  was never used by the thing that asks it, and each wallet load scanned the
  whole collection several times over.
*/
bookSaleSchema.index({ author: 1, soldAt: -1 })

/*
  One sale per buyer per book, and one sale per payment.

  Put here before anything writes to this collection, because the failure it
  prevents cannot be cleaned up afterwards: a checkout retried on a flaky
  connection writes a second row, and the author's earnings are counted twice
  in every statement from then on. A unique index refuses the duplicate at the
  database rather than relying on every future caller remembering to look
  first. `payment` is sparse because it is absent until purchases exist, and a
  plain unique index would collide every row whose payment is null against
  every other.
*/
bookSaleSchema.index({ book: 1, buyer: 1 }, { unique: true })
bookSaleSchema.index({ payment: 1 }, { unique: true, sparse: true })

const BookSale: Model<IBookSale> = mongoose.model<IBookSale>('BookSale', bookSaleSchema)

export default BookSale
