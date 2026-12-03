import { Types } from 'mongoose'

import BookSale from '../models/bookSale.js'
import { type CurrencyCode } from '../models/money.js'
import Withdrawal, { HOLDS_BALANCE } from '../models/withdrawal.js'

/**
 * What an author has earned, what they can ask for, and why the two differ.
 *
 * Computed every time, never stored. A balance field drifts from the sales
 * underneath it -- a webhook retried, a payout written twice, a migration
 * that touched one and not the other -- and the drift is silent until an
 * author says the figure is wrong. Here the sales ARE the balance.
 */

/**
 * How long a sale waits before it can be withdrawn.
 *
 * Money arrives from the provider at once and can go back for weeks: a card
 * disputed, a bank reversing, a refund agreed. Paying within minutes of a
 * sale means paying out of money that may not stay ours, and the only way to
 * get it back is to ask somebody who has already spent it.
 */
export const CLEARING_DAYS = 7

/**
 * The least an author may withdraw at once.
 *
 * Every payout costs a transfer fee and a person's attention, and a request
 * for fifty naira costs more than it moves. The floor is on the REQUEST, not
 * on earning -- somebody below it is waiting, not losing.
 */
export const MIN_WITHDRAWAL_MINOR = 500_000

export interface WalletSummary {
  currency: CurrencyCode
  lifetimeMinor: number
  availableMinor: number
  /** Earned, still inside the clearing window. Genuinely on its way. */
  clearingMinor: number
  /**
   * Earned, past the window, and attached to a payment somebody disputed.
   *
   * Reported apart from `clearingMinor` because it is not clearing and never
   * will. Folded together, an author was shown money that had gone back to a
   * card as "still on its way", with no date, for ever.
   */
  disputedMinor: number
  withdrawnMinor: number
  /**
   * How far the holds exceed what has cleared.
   *
   * Normally zero. It is not zero when a sale is disputed after a withdrawal
   * against it was approved, and that is exactly the state somebody needs to
   * see rather than have clamped away -- it is the only moment the system can
   * notice it is about to overpay, or already has.
   */
  overdrawnMinor: number
  nextClearsAt?: Date
  salesCount: number
  minimumMinor: number
  clearingDays: number
  /**
   * Set when an author has sales in more than one currency.
   *
   * Nothing here can add those together, and a wallet that tried produced a
   * number that was a quantity of nothing. When this is set the figures are
   * for `currency` alone and the rest need a person.
   */
  mixedCurrency?: CurrencyCode[]
}

/** The one place that decides which sales may be paid for. */
function salesMatch(author: Types.ObjectId, currency: CurrencyCode) {
  return { author, currency }
}

/**
 * Sales an author may actually be paid for: past the window, and not attached
 * to a payment somebody has disputed.
 *
 * The dispute flag is advisory everywhere else in this system -- nothing
 * un-grants a book, because a provider's retry or a mistaken dispute must not
 * take somebody's library away. Here it is not advisory. Handing over money
 * is the one action that cannot be reversed by a person looking at it
 * afterwards.
 */
function undisputed() {
  return [
    {
      $lookup: {
        from: 'payments',
        localField: 'payment',
        foreignField: '_id',
        as: 'paymentRow',
      },
    },
    /*
      A sale with no payment row is kept. `payment` is optional and a row
      written before that link existed has none; dropping those would quietly
      reduce what an author is owed, which is the worse of the two mistakes.
    */
    { $match: { 'paymentRow.disputedAt': { $exists: false } } },
  ]
}

/**
 * The currency an author's wallet is denominated in, and whether there is
 * more than one.
 *
 * Every sale is in naira today, which is exactly when hardcoding it is
 * invisible and wrong. An author may price a book in any supported currency,
 * so this reads what the sales actually say.
 */
async function currenciesOf(author: Types.ObjectId): Promise<CurrencyCode[]> {
  const rows = await BookSale.aggregate([
    { $match: { author } },
    { $group: { _id: '$currency', total: { $sum: '$authorEarningsMinor' } } },
    { $sort: { total: -1 } },
  ])
  return rows.map((row) => (row._id ?? 'NGN') as CurrencyCode)
}

/** The whole picture, for the author's own wallet screen. */
export async function walletFor(authorId: string): Promise<WalletSummary> {
  const author = new Types.ObjectId(authorId)
  const clearsBefore = new Date(Date.now() - CLEARING_DAYS * 24 * 60 * 60 * 1000)

  const currencies = await currenciesOf(author)
  const currency: CurrencyCode = currencies[0] ?? 'NGN'
  const match = salesMatch(author, currency)

  const [lifetime, cleared, disputed, nextSale, held] = await Promise.all([
    BookSale.aggregate([
      { $match: match },
      { $group: { _id: null, total: { $sum: '$authorEarningsMinor' }, count: { $sum: 1 } } },
    ]),
    BookSale.aggregate([
      { $match: { ...match, soldAt: { $lte: clearsBefore } } },
      ...undisputed(),
      { $group: { _id: null, total: { $sum: '$authorEarningsMinor' } } },
    ]),
    /*
      Disputed, at any age: money that is not coming, named as such.

      The window condition that used to be here looked harmless and was not.
      A sale charged back on day two of seven fell outside this figure and
      landed in `clearingMinor` instead -- so the author was shown it as
      money on its way, with a date, while the statement beside it marked the
      same sale as reversed. Which is the exact defect splitting these two
      figures apart was meant to end, reintroduced seven days at a time.

      A reversal does not become real when the window passes. It is real when
      it happens.
    */
    BookSale.aggregate([
      { $match: match },
      {
        $lookup: { from: 'payments', localField: 'payment', foreignField: '_id', as: 'paymentRow' },
      },
      { $match: { 'paymentRow.disputedAt': { $exists: true } } },
      { $group: { _id: null, total: { $sum: '$authorEarningsMinor' } } },
    ]),
    /*
      The soonest a sale becomes available -- and only one that actually will.
      Computed without the dispute check, this promised a date belonging to a
      sale that was never going to clear.
    */
    BookSale.aggregate([
      { $match: { ...match, soldAt: { $gt: clearsBefore } } },
      ...undisputed(),
      { $sort: { soldAt: 1 } },
      { $limit: 1 },
      { $project: { soldAt: 1 } },
    ]),
    Withdrawal.aggregate([
      { $match: { author, currency, status: { $in: HOLDS_BALANCE } } },
      { $group: { _id: null, total: { $sum: '$amountMinor' } } },
    ]),
  ])

  const lifetimeMinor = lifetime[0]?.total ?? 0
  const clearedMinor = cleared[0]?.total ?? 0
  const disputedMinor = disputed[0]?.total ?? 0
  const withdrawnMinor = held[0]?.total ?? 0

  const net = clearedMinor - withdrawnMinor

  return {
    currency,
    lifetimeMinor,
    availableMinor: Math.max(0, net),
    // Clearing is what is genuinely on its way: in-window, and not disputed.
    clearingMinor: Math.max(0, lifetimeMinor - clearedMinor - disputedMinor),
    disputedMinor,
    withdrawnMinor,
    // Surfaced rather than clamped away. See the field's own note.
    overdrawnMinor: Math.max(0, -net),
    ...(nextSale[0]
      ? { nextClearsAt: new Date(nextSale[0].soldAt.getTime() + CLEARING_DAYS * 86_400_000) }
      : {}),
    salesCount: lifetime[0]?.count ?? 0,
    minimumMinor: MIN_WITHDRAWAL_MINOR,
    clearingDays: CLEARING_DAYS,
    ...(currencies.length > 1 ? { mixedCurrency: currencies } : {}),
  }
}

/**
 * Whether this author may be paid this amount, right now.
 *
 * Asked at the moment of the request AND again before any money is released,
 * because the clearing window is worthless otherwise: it exists to catch a
 * reversal, and a reversal that lands after the request but before the
 * transfer would otherwise never be noticed by anything.
 */
export async function mayWithdraw(
  authorId: string,
  amountMinor: number,
  { enforceMinimum = true }: { enforceMinimum?: boolean } = {},
): Promise<{ ok: true; wallet: WalletSummary } | { ok: false; status: number; message: string }> {
  if (!Number.isInteger(amountMinor) || amountMinor < 1) {
    return { ok: false, status: 400, message: 'Enter an amount to withdraw' }
  }

  const wallet = await walletFor(authorId)

  if (wallet.mixedCurrency) {
    return {
      ok: false,
      status: 409,
      message:
        'Your sales are in more than one currency. We cannot total those automatically -- write to us and we will sort it out.',
    }
  }

  if (enforceMinimum && amountMinor < MIN_WITHDRAWAL_MINOR) {
    return {
      ok: false,
      status: 400,
      message: `The smallest withdrawal is ${MIN_WITHDRAWAL_MINOR / 100}.`,
    }
  }

  if (amountMinor > wallet.availableMinor) {
    return {
      ok: false,
      status: 409,
      message:
        wallet.clearingMinor > 0
          ? `You have ${wallet.availableMinor / 100} available. The rest is still clearing.`
          : `You have ${wallet.availableMinor / 100} available.`,
    }
  }

  return { ok: true, wallet }
}

/**
 * Whether money may be released against a request that already exists.
 *
 * The request's own hold is excluded from the holds, because it is the thing
 * being paid -- counting it would make every approved withdrawal look
 * unaffordable.
 */
export async function stillCovered(
  authorId: string,
  amountMinor: number,
  withdrawalId: Types.ObjectId,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const author = new Types.ObjectId(authorId)
  const clearsBefore = new Date(Date.now() - CLEARING_DAYS * 24 * 60 * 60 * 1000)

  const wallet = await walletFor(authorId)

  const [otherHolds] = await Withdrawal.aggregate([
    {
      $match: {
        author,
        _id: { $ne: withdrawalId },
        currency: wallet.currency,
        status: { $in: HOLDS_BALANCE },
      },
    },
    { $group: { _id: null, total: { $sum: '$amountMinor' } } },
  ])

  const cleared = await BookSale.aggregate([
    { $match: { author, currency: wallet.currency, soldAt: { $lte: clearsBefore } } },
    ...undisputed(),
    { $group: { _id: null, total: { $sum: '$authorEarningsMinor' } } },
  ])

  const coverage = (cleared[0]?.total ?? 0) - (otherHolds?.total ?? 0)
  if (amountMinor > coverage) {
    return {
      ok: false,
      message: `Only ${coverage / 100} of this is still covered by cleared sales -- a sale behind it may have been reversed. Do not transfer.`,
    }
  }
  return { ok: true }
}
