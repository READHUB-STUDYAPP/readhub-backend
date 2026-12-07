import mongoose, { Schema, Document, Model, Types } from 'mongoose'

/**
 * What somebody saves by paying for a year at once, as one number an
 * administrator owns.
 *
 * A single document found by a fixed key, the same shape as `commissionSetting`
 * and `billingSwitch`. A discount in an environment variable cannot be changed
 * without a deploy; a discount typed into each yearly plan drifts until no two
 * tiers agree and nobody can say what the offer actually is.
 *
 * BASIS POINTS, integer, for the same reason commission is. 1750 is 17.5%. A
 * percentage held as a float is the same mistake as a price held as a float --
 * and here the error lands in what somebody is charged for a year.
 *
 * This number does NOT reach into plans that already exist. A price is frozen
 * once a plan is on sale, because Flutterwave charges a subscriber against the
 * plan they joined. Changing the discount changes what the NEXT yearly plan is
 * created at; the ones already selling keep their price until an administrator
 * reprices them deliberately.
 */

export const YEARLY_DISCOUNT_KEY = 'yearlyDiscount'

/**
 * The ceiling, and it is not 10,000.
 *
 * A full 100% discount would derive a yearly price of zero, and a paid plan
 * priced at nothing is not a free tier -- it is a subscription that enrols at
 * the provider, renews, and charges nobody, which is a thing nobody can
 * usefully reason about. The free tier is how ReadHub gives something away.
 * 90% is far past any real offer and still leaves a price to charge.
 */
export const MAX_YEARLY_DISCOUNT_BPS = 9_000

/** 100%, for the arithmetic below. */
const BPS = 10_000

/** How many monthly payments a year costs when nothing is discounted. */
export const MONTHS_IN_YEAR = 12

export interface IYearlyDiscount extends Document {
  key: string
  /** Integer basis points off a year's worth of monthly payments. 1750 = 17.5%. */
  discountBps: number
  /** Why it was set to this, for the next person who asks. */
  note?: string
  changedBy?: Types.ObjectId
  changedAt: Date
}

const yearlyDiscountSchema = new Schema<IYearlyDiscount>(
  {
    key: { type: String, required: true, unique: true, default: YEARLY_DISCOUNT_KEY },
    discountBps: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      max: MAX_YEARLY_DISCOUNT_BPS,
      validate: {
        validator: Number.isInteger,
        message: 'A discount is a whole number of basis points',
      },
    },
    note: { type: String, trim: true, maxlength: 300 },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    changedAt: { type: Date, default: () => new Date() },
  },
  { timestamps: false },
)

/**
 * What a year costs, derived once and never in a browser.
 *
 * Returned together with the parts that produced it, because a screen that
 * wants to say "save ₦3,600" must not subtract two numbers itself -- that is
 * how a rounding rule ends up implemented twice and differently.
 *
 * The rounding favours the buyer. `Math.ceil` on the saving means a fraction
 * of a kobo always comes off the price rather than being kept, which mirrors
 * the commission split, where the fraction goes to the author. In both places
 * the rule is the same: when a division does not come out exactly, the party
 * who is not ReadHub gets the remainder.
 */
export function yearlyPriceFrom(
  monthlyMinor: number,
  discountBps: number,
): { fullMinor: number; savingMinor: number; priceMinor: number } {
  const fullMinor = monthlyMinor * MONTHS_IN_YEAR
  const savingMinor = Math.ceil((fullMinor * discountBps) / BPS)
  return { fullMinor, savingMinor, priceMinor: fullMinor - savingMinor }
}

/** The discount in force, or zero when nobody has set one. */
export async function yearlyDiscountBps(): Promise<number> {
  const row = await YearlyDiscount.findOne({ key: YEARLY_DISCOUNT_KEY }).lean()
  return row?.discountBps ?? 0
}

const YearlyDiscount: Model<IYearlyDiscount> = mongoose.model<IYearlyDiscount>(
  'YearlyDiscount',
  yearlyDiscountSchema,
)

export default YearlyDiscount
