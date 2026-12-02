import mongoose, { Schema, Document, Model, Types } from 'mongoose'

/**
 * What ReadHub keeps from a book sale, as one number an administrator owns.
 *
 * A single document found by a fixed key, the same shape as `billingSwitch`:
 * a rate that lives in an environment variable cannot be changed without a
 * deploy, and a rate that lives on each book drifts until no two listings
 * agree and nobody can say what the platform actually charges.
 *
 * BASIS POINTS, integer. 750 is 7.5%. A percentage held as a float is the
 * same mistake as a price held as a float -- 7.1% is not representable, and
 * the error lands in somebody's earnings. Basis points are exact, and a
 * hundredth of a percent is finer than any rate this business will set.
 */

export const COMMISSION_SETTING_KEY = 'commission'

/** 100% in basis points. A rate above this would pay a negative amount out. */
export const MAX_COMMISSION_BPS = 10_000

export interface ICommissionSetting extends Document {
  key: string
  /** Integer basis points of the sale price. 750 = 7.5%. */
  rateBps: number
  /** Why it was set to this, for the next person who asks. */
  note?: string
  changedBy?: Types.ObjectId
  changedAt: Date
}

const commissionSettingSchema = new Schema<ICommissionSetting>(
  {
    key: { type: String, required: true, unique: true, default: COMMISSION_SETTING_KEY },
    rateBps: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      max: MAX_COMMISSION_BPS,
      validate: {
        validator: Number.isInteger,
        message: 'A commission rate is whole basis points',
      },
    },
    note: { type: String, maxlength: 300 },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    changedAt: { type: Date, default: Date.now },
  },
  { timestamps: false },
)

const CommissionSetting: Model<ICommissionSetting> = mongoose.model<ICommissionSetting>(
  'CommissionSetting',
  commissionSettingSchema,
)

/**
 * The rate in force right now.
 *
 * Absent means zero, not a default rate picked by whoever wrote this file.
 * A deduction nobody chose must never come out of an author's earnings
 * because a configuration row had not been created yet -- the same reason
 * the billing switch defaults to on and features default to ungated. An
 * administrator sets a rate deliberately, and the audit trail shows when.
 */
export async function currentCommissionBps(): Promise<number> {
  const row = await CommissionSetting.findOne({ key: COMMISSION_SETTING_KEY }).lean()
  return row?.rateBps ?? 0
}

export interface PriceSplit {
  priceMinor: number
  commissionBps: number
  commissionMinor: number
  authorEarningsMinor: number
}

/**
 * Splits a price into what ReadHub keeps and what the author earns.
 *
 * The author's share is the remainder after the commission rather than its
 * own multiplication: computing both independently lets them disagree by a
 * minor unit on some prices, and then the books do not balance. One of the
 * two is derived, always, so commission + earnings == price exactly.
 *
 * The commission is floored, so a fraction of a kobo goes to the author. It
 * is a rounding rule rather than a generous one, but if a rule has to favour
 * somebody it should favour the person who wrote the book.
 *
 * Pure and synchronous: the purchase path will call this with the rate it has
 * already frozen onto the sale, not with whatever the rate is at that moment.
 */
export function splitPrice(priceMinor: number, commissionBps: number): PriceSplit {
  const price = Math.max(0, Math.trunc(priceMinor))
  const bps = Math.min(MAX_COMMISSION_BPS, Math.max(0, Math.trunc(commissionBps)))

  const commissionMinor = Math.floor((price * bps) / MAX_COMMISSION_BPS)

  return {
    priceMinor: price,
    commissionBps: bps,
    commissionMinor,
    authorEarningsMinor: price - commissionMinor,
  }
}

export default CommissionSetting
