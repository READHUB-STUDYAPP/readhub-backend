import PaymentIntent from '../../models/paymentIntent.js'
import { verifyByReference } from './flutterwave.js'
import { linkMissingSubscriptions } from './lifecycle.js'
import { remindUpcomingRenewals } from './remind.js'
import {
  applyUnappliedPayments,
  applyVerifiedTransaction,
  lapseOverdueSubscriptions,
  recordEvent,
} from './settle.js'

/**
 * The net under the webhook.
 *
 * Webhooks are an optimisation, not a mechanism. They get lost, they arrive at
 * a process that is mid-restart, they are dropped by a proxy, and Flutterwave
 * gives up retrying eventually. A payment system that only learns about money
 * through webhooks will, sooner or later, take somebody's money and give them
 * nothing -- and the first report of it will come from the customer.
 *
 * So every pending intent is asked about directly. Correctness rests on this;
 * the webhook only makes it fast.
 */

/** Left alone briefly so a reader is not raced while they are still paying. */
const SETTLE_AFTER_MINUTES = 5

/** After this a reference is treated as never completed, and closed. */
const GIVE_UP_AFTER_HOURS = 24

/** Bounded so one run cannot hold the provider's rate limit for everyone. */
const BATCH = 50

export interface ReconcileReport {
  checked: number
  granted: number
  stillPending: number
  closed: number
  graced: number
  expired: number
  /** Live subscriptions that gained a provider id, and so became cancellable. */
  linked: number
  /** Subscribers warned that a charge, or their last day, is coming. */
  reminded: number
}

export async function reconcilePayments(): Promise<ReconcileReport> {
  const now = Date.now()
  const report: ReconcileReport = {
    checked: 0,
    granted: 0,
    stillPending: 0,
    closed: 0,
    graced: 0,
    expired: 0,
    linked: 0,
    reminded: 0,
  }

  const pending = await PaymentIntent.find({
    status: 'pending',
    createdAt: { $lt: new Date(now - SETTLE_AFTER_MINUTES * 60_000) },
  })
    .sort({ createdAt: 1 })
    .limit(BATCH)

  for (const intent of pending) {
    report.checked += 1
    try {

    const found = await verifyByReference(intent.txRef)

    if (!found.ok) {
      /*
        Still no answer. An old intent is closed as abandoned -- but only after
        long enough that a real payment would certainly have shown up, because
        closing one that was merely slow would strand a paying customer.
      */
      const age = now - intent.createdAt.getTime()
      /*
        Only on a definite "no such transaction", never on any readable error.
        A 429 or a rotated key also comes back as `failed`, and closing a
        genuinely paid intent because the provider was rate limiting us loses
        somebody's money for good.
      */
      const notFound = /not found|no transaction|does not exist/i.test(found.message)
      if (found.kind === 'failed' && notFound && age > GIVE_UP_AFTER_HOURS * 3_600_000) {
        await PaymentIntent.updateOne(
          { _id: intent._id, status: 'pending' },
          { $set: { status: 'abandoned', failureReason: 'No payment found before expiry' } },
        )
        report.closed += 1
      } else {
        report.stillPending += 1
      }
      continue
    }

    // Recorded like any other news, so the audit trail shows the sweep found
    // it rather than the webhook -- which is itself worth knowing.
    await recordEvent({
      dedupeKey: `reconcile:${found.data.id}`,
      source: 'reconciliation',
      eventType: 'reconciliation.found',
      txRef: intent.txRef,
      flwTransactionId: String(found.data.id),
      payload: found.data,
    })

    const settled = await applyVerifiedTransaction(found.data, 'reconciliation')
    if (settled.outcome === 'granted') {
      report.granted += 1
      console.warn('[billing] a payment was only found by reconciliation', {
        txRef: intent.txRef,
      })
    } else if (settled.outcome === 'pending' || settled.outcome === 'unknown') {
      report.stillPending += 1
    }
    } catch (error) {
      // One bad intent must not take the rest of the batch with it, nor the
      // expiry pass that runs after the loop.
      console.error('[billing] could not reconcile an intent', { txRef: intent.txRef, error })
      report.stillPending += 1
    }
  }

  // Payments recorded but never turned into access -- the retry that makes an
  // interrupted grant recoverable instead of swallowed.
  await applyUnappliedPayments()

  /*
    Subscriptions we are billing but could not yet stop.

    Flutterwave does not hand back a subscription id on the charge, so it is
    looked up afterwards -- and if that lookup failed at the time, this is what
    makes sure it is not left failed. A live subscription without a provider id
    is one nobody can cancel.
  */
  try {
    report.linked = await linkMissingSubscriptions()
  } catch (error) {
    console.error('[billing] could not link provider subscriptions', error)
  }

  const lapsed = await lapseOverdueSubscriptions()
  report.graced = lapsed.graced
  report.expired = lapsed.expired

  /*
    The same question from the other end: that pass asks which periods have
    ended, this asks which are about to.

    Guarded separately so a reminder that throws cannot cost us the grace and
    expiry work above, which has already happened by this point and matters
    more -- nobody loses access because an email server was down.
  */
  try {
    const reminders = await remindUpcomingRenewals()
    report.reminded = reminders.reminded
  } catch (error) {
    console.error('[billing] could not send renewal reminders', error)
  }

  return report
}

/**
 * Runs the sweep on a timer.
 *
 * Every few minutes rather than every few seconds: the webhook is what makes
 * payment feel instant, and this only has to beat a person's patience, not a
 * network round trip.
 */
export function startReconciliation(): NodeJS.Timeout | null {
  /*
    Started regardless of whether Flutterwave is configured.

    Expiry needs a clock, not a provider, and review found that skipping the
    timer in an unconfigured environment meant no subscription ever lapsed --
    premium, permanently, for free. The provider calls inside simply find
    nothing to do.
  */
  const everyMs = 5 * 60_000
  console.log('[billing] reconciliation running every 5 minutes')

  return setInterval(() => {
    void reconcilePayments()
      .then((report) => {
        if (report.granted || report.closed || report.expired || report.linked || report.reminded) {
          console.log('[billing] reconciliation', report)
        }
      })
      .catch((error) => console.error('[billing] reconciliation failed', error))
  }, everyMs)
}
