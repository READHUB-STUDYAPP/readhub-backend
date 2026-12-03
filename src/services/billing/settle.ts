import type { Types } from 'mongoose'

import { isSupportedCurrency } from '../../models/money.js'
import Payment, { type IPayment } from '../../models/payment.js'
import PaymentEvent from '../../models/paymentEvent.js'
import PaymentIntent, {
  INTENT_RANK,
  type IPaymentIntent,
  type PaymentIntentStatus,
  type PaymentPurpose,
} from '../../models/paymentIntent.js'
import Book from '../../models/Books.js'
import BookSale from '../../models/bookSale.js'
import { currentCommissionBps, splitPrice } from '../../models/commissionSetting.js'
import Plan from '../../models/plan.js'
import Subscription from '../../models/subscription.js'
import { linkFlutterwaveSubscription } from './lifecycle.js'
import { auditSystem } from '../audit.js'
import { notify } from '../notification.service.js'
import { announcePayment, announcePaymentProblem } from './notify.js'
import { type FlwTransaction, paidAmountMinor, verifyTransaction } from './flutterwave.js'

/**
 * The one place a payment is honoured.
 *
 * Rewritten after review found three ways it took money and gave nothing. The
 * faults are worth recording, because the shape of this file is a direct
 * answer to each:
 *
 *   A subscription was modelled as one payment. Flutterwave debits the card
 *   every period, and every one of those renewals was read as a duplicate of
 *   the first and discarded -- so a subscriber would have been billed monthly
 *   and cut off after the first period. Money now lives in `Payment`, one row
 *   per charge, and the intent is only the checkout that began it.
 *
 *   Access was claimed before it was granted. The flag saying "this payment has
 *   been honoured" was set first and never reversed, so any failure between it
 *   and the subscription write consumed the payment permanently, with no retry
 *   able to find it. The claim is now the Payment row itself, and the work it
 *   authorises is replayable until it is recorded as done.
 *
 *   The concurrency guard did not guard anything. Two settlements of one
 *   transaction always targeted the same document, and a unique index only
 *   collides across documents. One row per transaction makes that index real.
 */

const PERIOD_DAYS: Record<string, number> = {
  monthly: 30,
  quarterly: 91,
  yearly: 365,
}

/** How long access survives a renewal that has not landed. */
const GRACE_DAYS = 3

/**
 * A renewal arriving sooner than this after the last one is not a renewal.
 *
 * Flutterwave debits a period apart. Two charges hours apart mean something
 * went wrong -- most likely two checkout sessions -- and the customer has been
 * charged twice. The access is still granted, because they paid for it, but it
 * is flagged so somebody can refund it.
 */
const SUSPICIOUS_GAP_MS = 24 * 3_600_000

const addDays = (from: Date, days: number) => new Date(from.getTime() + days * 86_400_000)

export type SettleResult =
  | { outcome: 'granted'; paymentId: string; kind: 'initial' | 'renewal' }
  | { outcome: 'already-processed' }
  | { outcome: 'rejected'; reason: string }
  | { outcome: 'pending'; reason: string }
  | { outcome: 'unknown'; reason: string }

/**
 * Records that we were told something.
 *
 * Returns false when this exact thing was recorded before. The key must carry
 * the status as well as the transaction: Flutterwave sends `failed` and then
 * `successful` for the same id when a second card attempt works, and keying on
 * the id alone would discard the success as a replay of the failure.
 */
export async function recordEvent(input: {
  dedupeKey: string
  source: 'webhook' | 'verify' | 'reconciliation'
  eventType: string
  txRef?: string
  flwTransactionId?: string
  payload: unknown
}): Promise<boolean> {
  try {
    await PaymentEvent.create(input)
    return true
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) return false
    throw error
  }
}

/** Closes out an event once it has been acted on, so a stuck one is visible. */
export async function markEventProcessed(dedupeKey: string, error?: string): Promise<void> {
  await PaymentEvent.updateOne({ dedupeKey }, { $set: { processedAt: new Date(), error } })
}

/** Asks the provider what a transaction is, then honours it. */
export async function settleTransaction(
  transactionId: string,
  source: 'webhook' | 'verify' | 'reconciliation',
): Promise<SettleResult> {
  const verified = await verifyTransaction(transactionId)

  if (!verified.ok) {
    // Unknown is not failure. The money may have moved, so it is left for the
    // sweep rather than written off.
    if (verified.kind === 'unknown') return { outcome: 'unknown', reason: verified.message }
    return { outcome: 'rejected', reason: verified.message }
  }

  return applyVerifiedTransaction(verified.data, source)
}

export async function applyVerifiedTransaction(
  transaction: FlwTransaction,
  source: 'webhook' | 'verify' | 'reconciliation',
): Promise<SettleResult> {
  const transactionId = String(transaction.id ?? '')
  if (!transactionId) return { outcome: 'rejected', reason: 'The transaction has no id' }

  const status = String(transaction.status ?? '').toLowerCase()
  if (status === 'pending') return { outcome: 'pending', reason: 'Flutterwave still has it pending' }

  const txRef = transaction.tx_ref
  const intent = txRef ? await PaymentIntent.findOne({ txRef }) : null

  if (status !== 'successful') {
    if (intent) {
      await moveIntentForward(intent, 'failed', {
        failureReason: transaction.processor_response ?? `Flutterwave reported ${status}`,
      })
    }
    return { outcome: 'rejected', reason: `Flutterwave reported ${status}` }
  }

  /*
    Currency validated rather than cast.

    An unknown code gives no minor-unit factor, which makes the converted
    amount NaN -- and `NaN < expected` is false, so an underpayment would sail
    through the check written to catch it.
  */
  if (!isSupportedCurrency(transaction.currency)) {
    return await refuse(intent, `Paid in unsupported currency ${transaction.currency}`)
  }

  const paid = paidAmountMinor(transaction)
  if (paid === undefined || !Number.isFinite(paid)) {
    return await refuse(intent, 'The transaction has no readable amount')
  }

  /*
    Which subscription this charge belongs to.

    An initial payment has an intent. A renewal may carry the original
    reference, a new one, or none we recognise -- Flutterwave does not document
    which -- so the subscription is found by the intent when there is one and
    by the paying customer when there is not.
  */
  const target = intent
    ? await targetFromIntent(intent, paid, transaction)
    : await targetFromCustomer(transaction)

  if ('reason' in target) return { outcome: 'rejected', reason: target.reason }

  /*
    Claim the transaction by writing the money down.

    One row per transaction, so the unique index collides across documents and
    actually prevents a second settlement. This is the guard; everything after
    it is replayable work that the row authorises.
  */
  let payment: IPayment
  try {
    payment = await Payment.create({
      flwTransactionId: transactionId,
      flwRef: transaction.flw_ref,
      txRef,
      kind: target.kind,
      subjectType: target.subjectType,
      subject: target.subject,
      purpose: target.purpose,
      plan: target.planId,
      book: target.bookId,
      subscription: target.subscriptionId,
      intent: intent?._id,
      amountMinor: paid,
      currency: transaction.currency,
      customerEmail: transaction.customer?.email,
      paidAt: new Date(),
    })
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      // Someone else already has this transaction. Make sure their work
      // finished rather than assuming it did.
      const existing = await Payment.findOne({ flwTransactionId: transactionId })
      if (existing && !existing.extendedTo) await applyPayment(existing)
      return { outcome: 'already-processed' }
    }
    throw error
  }

  if (target.suspicious) {
    console.error('[billing] POSSIBLE DOUBLE CHARGE -- refund review needed', {
      flwTransactionId: transactionId,
      subjectType: target.subjectType,
      subject: String(target.subject),
      previousPaidAt: target.previousPaidAt,
      amountMinor: paid,
      currency: transaction.currency,
    })
  }

  if (intent) {
    await moveIntentForward(intent, 'successful', { settledAt: new Date() })
    await PaymentIntent.updateOne(
      { _id: intent._id },
      {
        $set: {
          flwTransactionId: transactionId,
          flwRef: transaction.flw_ref,
          paidAmountMinor: paid,
          paidCurrency: transaction.currency,
          entitlementGrantedAt: new Date(),
        },
      },
    )
  }

  await applyPayment(payment)

  console.log('[billing] payment honoured', {
    kind: target.kind,
    subjectType: target.subjectType,
    via: source,
  })

  return { outcome: 'granted', paymentId: String(payment._id), kind: target.kind }
}

/* ------------------------------------------------------------- targeting */

interface Target {
  kind: 'initial' | 'renewal'
  subjectType: 'user' | 'community'
  subject: Types.ObjectId
  /**
   * What was bought, which decides what granting it means.
   *
   * Carried rather than worked out from whether `planId` or `bookId` is set,
   * for the same reason the intent carries it: a reader that re-derives the
   * answer is a reader that can get it wrong, and getting it wrong here means
   * settling a book purchase as a subscription.
   */
  purpose: PaymentPurpose
  planId?: Types.ObjectId
  bookId?: Types.ObjectId
  subscriptionId?: Types.ObjectId
  suspicious?: boolean
  previousPaidAt?: Date
}

/** The checkout this charge came from -- or a later charge on the same ref. */
async function targetFromIntent(
  intent: IPaymentIntent,
  paid: number,
  transaction: FlwTransaction,
): Promise<Target | { reason: string }> {
  if (transaction.currency !== intent.currency) {
    return { reason: `Paid in ${transaction.currency}, expected ${intent.currency}` }
  }
  if (paid < intent.expectedAmountMinor) {
    return { reason: `Paid ${paid}, expected ${intent.expectedAmountMinor}` }
  }

  /*
    A book is bought outright, so none of the subscription reasoning below
    applies to it. There is no renewal to recognise, no running subscription
    to extend, and no "they paid twice in quick succession" to be suspicious
    of -- somebody buying two books in a minute is a good day, not a fault.
  */
  if (intent.purpose === 'book') {
    if (!intent.book) return { reason: 'A book purchase with no book on it' }

    /*
      Paying twice for the SAME book is suspicious. Paying for two books in a
      minute is a good afternoon.

      The first version of this returned without ever setting `suspicious`,
      reasoning about the second case and quietly covering the first -- so a
      second charge for one book produced a payment row, no sale (the unique
      index refuses it), no audit entry and no warning. Nothing in the system
      could tell you it had happened, on the one purchase type where the buyer
      has nothing recurring to notice.

      The intent carries the book, so asking is one query.
    */
    const alreadyPaid = await Payment.findOne({
      subject: intent.subject,
      purpose: 'book',
      book: intent.book,
    })
      .select('paidAt')
      .lean()

    return {
      kind: 'initial',
      subjectType: intent.payerType,
      subject: intent.subject,
      purpose: 'book',
      bookId: intent.book,
      suspicious: Boolean(alreadyPaid),
      previousPaidAt: alreadyPaid?.paidAt,
    }
  }

  if (!intent.plan) return { reason: 'A subscription payment with no plan on it' }

  const previous = await Payment.find({
    subjectType: intent.payerType,
    subject: intent.subject,
    // Not 'subscription': a legacy row has no `purpose` and would be missed,
    // which turns every existing subscriber's renewal into a first payment and
    // stops the double-charge detector firing for them. See `targetFromCustomer`.
    purpose: { $ne: 'book' },
  })
    .sort({ paidAt: -1 })
    .limit(1)
    .lean()

  const last = previous[0]
  const subscription = await Subscription.findOne({
    subjectType: intent.payerType,
    subject: intent.subject,
    status: { $in: ['active', 'past_due', 'cancelling'] },
  })
    .select('_id')
    .lean()

  return {
    // A second charge against a reference that already paid is a renewal
    // Flutterwave kept the reference for -- or a double charge. Either way the
    // customer paid, so it is honoured; the gap decides whether it is flagged.
    kind: last ? 'renewal' : 'initial',
    subjectType: intent.payerType,
    subject: intent.subject,
    purpose: 'subscription',
    planId: intent.plan,
    subscriptionId: subscription?._id,
    suspicious: Boolean(last && Date.now() - last.paidAt.getTime() < SUSPICIOUS_GAP_MS),
    previousPaidAt: last?.paidAt,
  }
}

/** A renewal with a reference we never issued: found by who is paying. */
async function targetFromCustomer(
  transaction: FlwTransaction,
): Promise<Target | { reason: string }> {
  const email = transaction.customer?.email
  if (!email) return { reason: 'No reference and no customer to match on' }

  /*
    Subscription payments only.

    This path exists for a renewal Flutterwave charged under a reference we
    never issued, and it works by finding what that customer last paid for. A
    book purchase is not something that renews, so matching one here would
    read an unexplained charge as a second copy of a book somebody bought once
    -- granting it again and recording a sale that nobody made.
  */
  /*
    Anything that is not a book, which is not the same as "is a subscription".

    `purpose` has a schema default, and a Mongoose default applies only when a
    document is created. Every payment taken before this field existed has no
    `purpose` at all, so `{ purpose: 'subscription' }` matched none of them --
    and this is the path every recurring renewal takes, because Flutterwave
    issues its own reference for later debits. Written that way, every existing
    subscriber would have been charged on schedule, found no earlier payment to
    attach it to, been granted nothing, and lapsed. Silently: this path returns
    before `refuse()`, so there would have been no audit entry and no row in
    the ungranted-payments count either.

    `$ne: 'book'` matches the absent field and asks the same question safely.
  */
  const previous = await Payment.find({ customerEmail: email, purpose: { $ne: 'book' } })
    .sort({ paidAt: -1 })
    .limit(1)
    .lean()

  const last = previous[0]
  if (!last) return { reason: `No earlier payment from ${email} to attach this to` }

  const subscription = await Subscription.findOne({
    subjectType: last.subjectType,
    subject: last.subject,
  })
    .sort({ createdAt: -1 })
    .select('_id')
    .lean()

  return {
    kind: 'renewal',
    subjectType: last.subjectType,
    subject: last.subject,
    purpose: 'subscription',
    planId: last.plan,
    subscriptionId: subscription?._id,
    suspicious: Date.now() - last.paidAt.getTime() < SUSPICIOUS_GAP_MS,
    previousPaidAt: last.paidAt,
  }
}

/* ------------------------------------------------------------- granting */

/**
 * Turns a recorded payment into a book somebody owns.
 *
 * Three things have to happen together and exactly once: the sale is written
 * with the terms it was sold on, the reader gets their copy, and the payment
 * is marked as applied so no later sweep does any of it again.
 *
 * The sale row is the record of what the author is owed, so the commission is
 * read once, here, and frozen onto it. Raising the rate next quarter must not
 * restate what somebody earned last quarter -- their statement would stop
 * matching what they were paid, and nothing would be left saying what the
 * terms actually were.
 *
 * Idempotence rests on the unique index over `{ book, buyer }`, not on
 * checking first and writing after. Webhooks arrive twice and the sweep runs
 * beside them, so a check-then-write is a race with real money in it; a
 * duplicate key is the database refusing, which no amount of concurrency can
 * talk its way past.
 */
async function applyBookPayment(payment: IPayment): Promise<void> {
  if (!payment.book) {
    console.error('[billing] a book payment with no book; cannot grant', {
      payment: String(payment._id),
    })
    return
  }

  const book = await Book.findById(payment.book).lean()
  if (!book) {
    /*
      The book was deleted between paying and settling. There is nothing to
      hand over and no amount of retrying will produce one.

      Recorded and marked applied rather than left unapplied. The retry sweep
      takes the fifty oldest unapplied payments every few minutes, so a
      permanently ungrantable one sits at the head of that queue for ever and
      fifty of them starve every newer payment behind them. Marking it stops
      the jam; the audit entry is what makes sure somebody can still find the
      person who paid and has nothing.
    */
    console.error('[billing] book payment for a book that is gone', {
      payment: String(payment._id),
      book: String(payment.book),
      buyer: String(payment.subject),
      amountMinor: payment.amountMinor,
    })

    await auditSystem({
      category: 'money',
      action: 'book.purchase.ungrantable',
      target: { type: 'book', id: String(payment.book) },
      metadata: {
        payment: String(payment._id),
        buyer: String(payment.subject),
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        reason: 'the book no longer exists',
      },
    })

    payment.extendedTo = new Date()
    await payment.save()
    return
  }

  const rateBps = await currentCommissionBps()
  /*
    What was actually charged, not what the book says it costs now.

    `book.priceMinor` is a field its author may edit at any moment, including
    between the card being charged and this running -- a window that is the
    webhook round trip at best, and up to the settle delay plus a sweep
    interval when a webhook is lost. Reading it here meant the sale could
    record a figure nobody ever paid, in either direction, and `BookSale`
    exists precisely to be the frozen answer to "what was this author owed,
    and why".

    `payment.amountMinor` is what the provider reported taking, and
    `targetFromIntent` has already refused anything below the amount frozen on
    the intent. It is the only number here that money actually moved for.
  */
  const split = splitPrice(payment.amountMinor, rateBps)

  try {
    await BookSale.create({
      book: book._id,
      // Snapshotted: a title can be edited, a receipt cannot.
      bookTitle: book.title,
      authorProfile: book.authorProfile,
      author: book.uploadedBy,
      buyer: payment.subject,
      priceMinor: split.priceMinor,
      currency: payment.currency,
      commissionBps: split.commissionBps,
      commissionMinor: split.commissionMinor,
      authorEarningsMinor: split.authorEarningsMinor,
      payment: payment._id,
      soldAt: new Date(),
    })
  } catch (error) {
    /*
      Already sold to this buyer. Not an error and not a second charge: a
      webhook and the sweep both arriving is the ordinary case, and the index
      is what makes them agree. Falls through so the copy and the payment are
      still settled, because the first attempt may have stopped here.
    */
    if ((error as { code?: number })?.code !== 11000) throw error
  }

  /*
    Their copy. The same shape Explore makes for a free book -- a row of their
    own carrying `sourceBookId` back to the original -- so everything that
    already understands a library understands a bought book too, and the
    review gate, which looks for exactly this, needs nothing added to it.
  */
  const existingCopy = await Book.findOne({
    uploadedBy: payment.subject,
    sourceBookId: book._id,
  })
    .select('_id')
    .lean()

  if (!existingCopy) {
    try {
      await Book.create({
        title: book.title,
        coverImageUrl: book.coverImageUrl,
        fileUrl: book.fileUrl,
        pages: book.pages,
        uploadedBy: payment.subject,
        sourceBookId: book._id,
        /*
          The copy is not a listing and must never look like one. Not public,
          no price, no author profile -- the same shape Explore makes for a
          free book. Anything more would put a bought book back on the shelf
          as a free one, where `freeToAddFilter` would hand it to anybody.
        */
        isPublic: false,
      })
    } catch (error) {
      /*
        The other worker got there first. The check above is a courtesy; the
        unique index is what decides, because the webhook and the sweep reach
        this together often enough that checking first is a race with somebody
        else's reading progress in it.
      */
      if ((error as { code?: number })?.code !== 11000) throw error
    }
  }

  payment.extendedTo = new Date()
  await payment.save()

  /*
    The entry and the notice, both of which the subscription path has and this
    did not.

    The audit entry answers "they say they paid and have nothing". The notice
    matters more: the first live payment on this platform showed what it costs
    to take money and show somebody nothing at all -- a reader in that position
    pays again, which on a book is a second charge nobody would have caught
    until this commit's sibling fix started flagging it.
  */
  await auditSystem({
    category: 'money',
    action: 'book.purchase.granted',
    target: { type: 'book', id: String(book._id), label: book.title },
    metadata: {
      payment: String(payment._id),
      buyer: String(payment.subject),
      priceMinor: split.priceMinor,
      commissionBps: split.commissionBps,
      authorEarningsMinor: split.authorEarningsMinor,
      currency: payment.currency,
    },
  })

  await notify({
    user: String(payment.subject),
    type: 'PAYMENT_SUCCESSFUL',
    category: 'system',
    title: 'Your book is ready',
    message: `${book.title} is in your library.`,
    actionRoute: '/library',
    // Keyed on the charge, so the webhook and the sweep both reaching this
    // payment cannot tell the same buyer about it twice.
    dedupeKey: `book:${payment.flwTransactionId}:${String(payment.subject)}`,
  })

  console.log('[billing] book sold', {
    book: String(book._id),
    buyer: String(payment.subject),
    priceMinor: split.priceMinor,
    commissionBps: split.commissionBps,
  })
}

/**
 * Turns a recorded payment into time on a subscription.
 *
 * Safe to call again, and designed to be: `extendedTo` is written last, so a
 * payment whose subscription write failed is still findable and still owed.
 * The earlier version claimed first and granted second, which meant any
 * failure in between swallowed the money with nothing able to find it.
 */
export async function applyPayment(payment: IPayment): Promise<void> {
  if (payment.extendedTo) return

  /*
    A book is handed over once and never again.

    Split on the purpose recorded on the row rather than on which field
    happens to be filled in, so a payment that somehow carries both, or
    neither, fails here instead of being granted as whichever one is checked
    first.
  */
  if (payment.purpose === 'book') {
    await applyBookPayment(payment)
    return
  }

  if (!payment.plan) {
    console.error('[billing] a subscription payment with no plan; cannot grant', {
      payment: String(payment._id),
    })
    return
  }

  const plan = await Plan.findById(payment.plan).lean()
  if (!plan) {
    console.error('[billing] payment has no plan; cannot grant', {
      payment: String(payment._id),
    })
    return
  }

  const days = PERIOD_DAYS[plan.interval] ?? 30
  const now = new Date()

  const existing = await Subscription.findOne({
    subjectType: payment.subjectType,
    subject: payment.subject,
    status: { $in: ['active', 'past_due', 'cancelling'] },
  })

  let extendedTo: Date

  if (existing) {
    // From the later of now and what they already paid for, so a renewal
    // arriving early does not eat the remainder of the current period.
    const from = existing.currentPeriodEnd > now ? existing.currentPeriodEnd : now
    extendedTo = addDays(from, days)
    existing.plan = plan._id as Types.ObjectId
    existing.status = 'active'
    existing.currentPeriodEnd = extendedTo
    existing.graceUntil = undefined
    await existing.save()
    payment.subscription = existing._id as Types.ObjectId
  } else {
    extendedTo = addDays(now, days)
    try {
      const created = await Subscription.create({
        subjectType: payment.subjectType,
        subject: payment.subject,
        plan: plan._id,
        status: 'active',
        originIntent: payment.intent,
        flwCustomerEmail: payment.customerEmail,
        startedAt: now,
        currentPeriodEnd: extendedTo,
      })
      payment.subscription = created._id as Types.ObjectId
    } catch (error) {
      /*
        Another payment created the subscription between the read and this
        write. Extend theirs rather than failing -- the unique index did its
        job, and this payment still owes the customer a period.
      */
      if ((error as { code?: number })?.code === 11000) {
        const other = await Subscription.findOne({
          subjectType: payment.subjectType,
          subject: payment.subject,
          status: { $in: ['active', 'past_due', 'cancelling'] },
        })
        if (!other) throw error
        const from = other.currentPeriodEnd > now ? other.currentPeriodEnd : now
        extendedTo = addDays(from, days)
        other.currentPeriodEnd = extendedTo
        other.status = 'active'
        other.graceUntil = undefined
        await other.save()
        payment.subscription = other._id as Types.ObjectId
      } else {
        throw error
      }
    }
  }

  // Last, so an interrupted grant is retried rather than lost.
  payment.extendedTo = extendedTo
  await payment.save()

  /*
    The entry that matters most on this whole page.

    "They say they paid and have nothing" is answered here: what was taken,
    against which plan, and what period it bought. Written after the grant is
    durable, so an entry can never claim access that was not given.
  */
  await auditSystem({
    category: 'money',
    action: 'payment.granted',
    target: { type: payment.subjectType, id: payment.subject },
    metadata: {
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      kind: payment.kind,
      flwTransactionId: payment.flwTransactionId,
      extendedTo,
      plan: plan.name,
    },
  })

  /*
    Tell them. There was nothing here, and the first live payment showed what
    that costs: the webhook could not be read, the sweep honoured the charge
    fifty-five seconds later, and in between somebody had paid and been shown
    nothing at all. A reader in that position pays again.

    Keyed on the transaction, so the webhook and the sweep both reaching this
    payment cannot announce it twice.
  */
  await announcePayment({
    subjectType: payment.subjectType,
    subject: String(payment.subject),
    planName: plan.name,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    renewsOn: extendedTo,
    kind: payment.kind,
    flwTransactionId: payment.flwTransactionId,
  })

  /*
    Find out which Flutterwave subscription is now debiting this card.

    After the grant, and never allowed to fail it: the customer has paid and
    must get their period whether or not this lookup succeeds. But it has to
    happen, because without the provider's subscription id there is no way to
    ever stop the recurring debit. The sweep retries whatever is missed here.
  */
  if (payment.subscription) {
    try {
      const linked = await Subscription.findById(payment.subscription)
      if (linked) await linkFlutterwaveSubscription(linked, payment.customerEmail)
    } catch (error) {
      console.warn('[billing] could not link the provider subscription', error)
    }
  }
}

/** Payments that were recorded but never turned into access. */
export async function applyUnappliedPayments(limit = 50): Promise<number> {
  const owed = await Payment.find({ extendedTo: { $exists: false } })
    .sort({ paidAt: 1 })
    .limit(limit)

  let applied = 0
  for (const payment of owed) {
    try {
      await applyPayment(payment)
      applied += 1
      console.warn('[billing] a paid-for period was only granted on retry', {
        payment: String(payment._id),
      })
    } catch (error) {
      console.error('[billing] could not grant a recorded payment', error)
    }
  }
  return applied
}

/* ------------------------------------------------------------- lifecycle */

async function refuse(
  intent: IPaymentIntent | null,
  reason: string,
): Promise<{ outcome: 'rejected'; reason: string }> {
  if (intent) await moveIntentForward(intent, 'failed', { failureReason: reason })

  /*
    The customer has been charged and is getting nothing, so this is an
    operator's problem, not a log line. Recorded loudly enough to be found.
  */
  console.error('[billing] PAYMENT TAKEN BUT REFUSED -- refund review needed', {
    txRef: intent?.txRef,
    reason,
  })

  // Somebody has been charged and given nothing. This is the queue an
  // operator works from, so it is recorded as a failure rather than a note.
  await auditSystem({
    category: 'money',
    action: 'payment.refused',
    outcome: 'failure',
    target: { type: intent?.payerType, id: intent?.subject },
    metadata: { txRef: intent?.txRef, reason },
  })

  return { outcome: 'rejected', reason }
}

/** Statuses only climb, so an out-of-order message cannot undo a payment. */
async function moveIntentForward(
  intent: IPaymentIntent,
  next: PaymentIntentStatus,
  extra: Partial<IPaymentIntent> = {},
): Promise<void> {
  if (INTENT_RANK[next] <= INTENT_RANK[intent.status] && intent.status !== 'pending') return

  const result = await PaymentIntent.updateOne(
    { _id: intent._id, status: { $ne: 'successful' } },
    { $set: { status: next, ...extra } },
  )
  // Only believed when the write actually matched, so the in-memory document
  // cannot disagree with the database.
  if (result.modifiedCount > 0) intent.status = next
}

/**
 * Grace, then expiry.
 *
 * Both statuses that can fall out of a paid period are swept, not just
 * `active`. The earlier version only granted grace to `active`, which meant a
 * `cancelling` subscription never received a `graceUntil` and so could never
 * match the expiry query -- cancelling would have meant access forever.
 */
export async function lapseOverdueSubscriptions(): Promise<{ graced: number; expired: number }> {
  const now = new Date()

  const graceUntil = addDays(now, GRACE_DAYS)

  /*
    Read before writing, so there is somebody to tell afterwards.

    Only the ones that were `active` are told their payment failed. A
    `cancelling` subscription reaching its period end is not a failed renewal
    -- it is exactly what the subscriber asked for, and telling them we could
    not take a payment they deliberately stopped would be alarming nonsense.
  */
  const aboutToGrace = await Subscription.find({
    status: 'active',
    currentPeriodEnd: { $lt: now },
    graceUntil: { $exists: false },
  })
    .select('subjectType subject plan')
    .populate('plan', 'name')
    .lean()

  const graced = await Subscription.updateMany(
    {
      status: { $in: ['active', 'cancelling'] },
      currentPeriodEnd: { $lt: now },
      graceUntil: { $exists: false },
    },
    { $set: { status: 'past_due', graceUntil } },
  )

  for (const row of aboutToGrace) {
    await announcePaymentProblem({
      subjectType: row.subjectType,
      subject: String(row.subject),
      planName: (row.plan as unknown as { name?: string })?.name,
      graceUntil,
    })
  }

  const expired = await Subscription.updateMany(
    { status: { $in: ['past_due', 'cancelling'] }, graceUntil: { $lt: now } },
    { $set: { status: 'expired', endedAt: now }, $unset: { graceUntil: '' } },
  )

  return { graced: graced.modifiedCount, expired: expired.modifiedCount }
}
