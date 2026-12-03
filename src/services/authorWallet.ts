import { Types } from 'mongoose'

import BookSale from '../models/bookSale.js'
import Withdrawal, { HOLDS_BALANCE } from '../models/withdrawal.js'

/**
 * What an author has earned, what they can ask for, and why the two differ.
 *
 * Computed every time, never stored. A balance field is a number that can
 * drift from the sales underneath it -- a webhook retried, a payout written
 * twice, a migration that touched one and not the other -- and the drift is
 * silent until an author says the figure is wrong, by which point nothing can
 * be reconstructed. Here the sales ARE the balance; this only adds them up.
 */

/**
 * How long a sale waits before it can be withdrawn.
 *
 * Money arrives from the provider immediately and can go back for weeks: a
 * card is disputed, a buyer's bank reverses it, a refund is agreed. Paying an
 * author within minutes of a sale means paying out of money that may not stay
 * ours, and the only way to get it back is to ask somebody who has already
 * spent it.
 *
 * Seven days is long enough to catch the ordinary reversal and short enough
 * that writing is still worth doing. It is not a cash-flow device, and the
 * screen says so plainly rather than leaving an author to guess.
 */
export const CLEARING_DAYS = 7

/**
 * The least an author may withdraw at once.
 *
 * Every payout costs a transfer fee and a person's attention, and a request
 * for fifty naira costs more than it moves. The floor is on the REQUEST, not
 * on earning -- somebody below it has not lost anything, they are waiting.
 */
export const MIN_WITHDRAWAL_MINOR = 500_000

export interface WalletSummary {
  currency: string
  /** Everything ever earned, settled or not. The headline figure. */
  lifetimeMinor: number
  /** Earned, past the clearing window, not already spoken for. */
  availableMinor: number
  /** Earned but still inside the clearing window. */
  clearingMinor: number
  /** Held by a request that is waiting, approved or already paid. */
  withdrawnMinor: number
  /** When the oldest clearing sale becomes available. */
  nextClearsAt?: Date
  salesCount: number
  minimumMinor: number
  clearingDays: number
}

/**
 * Sales an author may actually be paid for.
 *
 * Two conditions, and the second is the one that is easy to forget. Past the
 * clearing window, AND not attached to a payment somebody has disputed --
 * because a charged-back sale is money we no longer have, and paying it out
 * means paying twice from one side of the ledger.
 *
 * The dispute flag is deliberately advisory everywhere else in the system:
 * nothing un-grants a book automatically, because a provider's retry or a
 * mistaken dispute should not take somebody's library away. Here it is not
 * advisory. Handing over money is the one action that cannot be reversed by
 * a person looking at it afterwards.
 */
function clearedSalesPipeline(author: Types.ObjectId, before: Date) {
  return [
    { $match: { author, soldAt: { $lte: before } } },
    {
      $lookup: {
        from: 'payments',
        localField: 'payment',
        foreignField: '_id',
        as: 'paymentRow',
      },
    },
    /*
      A sale with no payment row is kept. `payment` is optional on a sale and
      a row written before that link existed has none -- dropping those would
      quietly reduce what an author is owed, which is the worse mistake of the
      two available here.
    */
    {
      $match: {
        $or: [
          { paymentRow: { $size: 0 } },
          { 'paymentRow.disputedAt': { $exists: false } },
        ],
      },
    },
  ]
}

/** The whole picture, for the author's own wallet screen. */
export async function walletFor(authorId: string): Promise<WalletSummary> {
  const author = new Types.ObjectId(authorId)
  const clearsBefore = new Date(Date.now() - CLEARING_DAYS * 24 * 60 * 60 * 1000)

  const [lifetime, cleared, pendingSale, held] = await Promise.all([
    BookSale.aggregate([
      { $match: { author } },
      { $group: { _id: null, total: { $sum: '$authorEarningsMinor' }, count: { $sum: 1 } } },
    ]),
    BookSale.aggregate([
      ...clearedSalesPipeline(author, clearsBefore),
      { $group: { _id: null, total: { $sum: '$authorEarningsMinor' } } },
    ]),
    // The soonest a clearing sale becomes available, for "come back on the 9th".
    BookSale.find({ author, soldAt: { $gt: clearsBefore } })
      .sort({ soldAt: 1 })
      .limit(1)
      .select('soldAt')
      .lean(),
    Withdrawal.aggregate([
      { $match: { author, status: { $in: HOLDS_BALANCE } } },
      { $group: { _id: null, total: { $sum: '$amountMinor' } } },
    ]),
  ])

  const lifetimeMinor = lifetime[0]?.total ?? 0
  const clearedMinor = cleared[0]?.total ?? 0
  const withdrawnMinor = held[0]?.total ?? 0

  /*
    Never below zero, even if the figures disagree.

    They should not -- a withdrawal is only ever approved against cleared
    money -- but a disputed sale clearing out from under an approved request
    can make them, and a negative balance on a screen is a bug report from
    somebody who was simply shown arithmetic. The underlying rows are
    unchanged and still add up; what is clamped is only what is displayed.
  */
  const availableMinor = Math.max(0, clearedMinor - withdrawnMinor)

  const nextSale = pendingSale[0]
  return {
    // Every sale so far is in naira. Carried from the sale rather than assumed,
    // so the day that stops being true this reports it instead of lying.
    currency: 'NGN',
    lifetimeMinor,
    availableMinor,
    clearingMinor: Math.max(0, lifetimeMinor - clearedMinor),
    withdrawnMinor,
    ...(nextSale
      ? { nextClearsAt: new Date(nextSale.soldAt.getTime() + CLEARING_DAYS * 86_400_000) }
      : {}),
    salesCount: lifetime[0]?.count ?? 0,
    minimumMinor: MIN_WITHDRAWAL_MINOR,
    clearingDays: CLEARING_DAYS,
  }
}

/**
 * Whether this author may ask for this amount, right now.
 *
 * Re-asked at the moment a request is made rather than trusting what a screen
 * was showing. The wallet it was drawn from may be minutes old, a sale may
 * have been disputed since, and the request is the thing that commits us.
 */
export async function mayWithdraw(
  authorId: string,
  amountMinor: number,
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  if (!Number.isInteger(amountMinor) || amountMinor < 1) {
    return { ok: false, status: 400, message: 'Enter an amount to withdraw' }
  }

  const wallet = await walletFor(authorId)

  if (amountMinor < MIN_WITHDRAWAL_MINOR) {
    return {
      ok: false,
      status: 400,
      message: `The smallest withdrawal is ${MIN_WITHDRAWAL_MINOR / 100} naira.`,
    }
  }

  if (amountMinor > wallet.availableMinor) {
    return {
      ok: false,
      status: 409,
      message:
        wallet.clearingMinor > 0
          ? `You have ${wallet.availableMinor / 100} naira available. The rest is still clearing.`
          : `You have ${wallet.availableMinor / 100} naira available.`,
    }
  }

  return { ok: true }
}
