import type { Types } from 'mongoose'

import type { CurrencyCode } from '../../models/money.js'
import Plan from '../../models/plan.js'
import Subscription from '../../models/subscription.js'
import { announceRenewalDue } from './notify.js'

/**
 * Warning people before the charge, rather than only after it failed.
 *
 * Billing said three things and all of them were after the fact: a receipt
 * once the money had gone, a failure notice three days after it had not, and
 * a cancellation confirmation. Nothing was said while a subscriber could
 * still do anything about it -- and the two commonest reasons a card declines
 * here, an expired card and an empty account on the day, are both things
 * somebody fixes in a minute if they know the date.
 *
 * Runs inside the reconciliation sweep that already handles grace and expiry,
 * because the question is the same one from the other end: that pass asks
 * which periods have ended, this asks which are about to.
 */

/**
 * How far ahead to warn.
 *
 * Long enough to move money into the account or replace a card, short enough
 * that the date still means something when it arrives. Three matches the
 * grace window, which makes the whole sequence symmetrical: three days of
 * warning, the charge, then three days of grace if it fails.
 */
export const REMIND_DAYS = 3

/**
 * Subscriptions that are not worth reminding about.
 *
 * `past_due` has already failed and been told so by the problem notice, and
 * following that with "your plan renews soon" would be nonsense. `expired` is
 * over. Only a live subscription has a charge coming, and only a cancelling
 * one has a last day worth knowing.
 */
const REMINDABLE = ['active', 'cancelling'] as const

export interface RemindReport {
  reminded: number
}

export async function remindUpcomingRenewals(): Promise<RemindReport> {
  const now = new Date()
  const horizon = new Date(now.getTime() + REMIND_DAYS * 24 * 60 * 60 * 1000)

  /*
    Only the window, and only what has not been told yet.

    `currentPeriodEnd: { $gt: now }` matters as much as the upper bound: a
    period that has already ended is the grace sweep's business, and a
    reminder for a date in the past would be both useless and alarming. The
    index on { status, currentPeriodEnd } already exists for the expiry query
    and serves this one too.
  */
  const due = await Subscription.find({
    status: { $in: REMINDABLE },
    currentPeriodEnd: { $gt: now, $lte: horizon },
    graceUntil: { $exists: false },
  })
    .select('subjectType subject plan status currentPeriodEnd renewalRemindedFor')
    .lean()

  let reminded = 0

  for (const row of due) {
    /*
      Claimed with the write, not with a read.

      This sweep runs every five minutes, and a check-then-send would mail the
      same person twelve times an hour the moment two passes overlapped. The
      precondition on `renewalRemindedFor` is what makes the claim exclusive:
      whoever's update modifies the row is the one that sends, and a second
      pass finds the date already there and matches nothing.

      Marked BEFORE telling anybody, deliberately. The failure modes are not
      symmetrical -- marking first risks one person missing one reminder if
      the send then throws, while telling first risks mailing somebody on a
      loop forever, and `announceRenewalDue` swallows its own errors anyway.
    */
    const claimed = await Subscription.findOneAndUpdate(
      {
        _id: row._id,
        $or: [
          { renewalRemindedFor: { $exists: false } },
          { renewalRemindedFor: { $ne: row.currentPeriodEnd } },
        ],
      },
      { $set: { renewalRemindedFor: row.currentPeriodEnd } },
    )
      .select('_id')
      .lean()

    if (!claimed) continue

    /*
      The plan is read per row rather than populated, because a plan that has
      been archived or repriced since the subscription started still has to
      name itself and its price correctly: what is being charged is what this
      subscription points at, not whatever replaced it.
    */
    const plan = await Plan.findById(row.plan as Types.ObjectId)
      .select('name amountMinor currency')
      .lean()

    if (!plan) {
      // Nothing to say without a plan: no name and no amount. The row keeps
      // its marker so this does not spin, and the sale itself is unaffected.
      console.warn('[billing] renewal reminder skipped, plan missing', {
        subscription: String(row._id),
      })
      continue
    }

    await announceRenewalDue({
      subjectType: row.subjectType,
      subject: String(row.subject),
      planName: plan.name,
      amountMinor: plan.amountMinor,
      currency: plan.currency as CurrencyCode,
      renewsOn: row.currentPeriodEnd,
      // The same date means opposite things. On a cancelling subscription it
      // is the day access stops, and calling that a renewal would be wrong in
      // the direction that makes people angry.
      ending: row.status === 'cancelling',
    })

    reminded += 1
  }

  return { reminded }
}
