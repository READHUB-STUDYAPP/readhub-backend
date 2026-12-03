import crypto from 'crypto'
import { Types } from 'mongoose'

import AuthorProfile from '../../models/authorProfile.js'
import Book, { onSaleFilter } from '../../models/Books.js'
import { isSupportedCurrency } from '../../models/money.js'
import BookSale from '../../models/bookSale.js'
import Plan, { type PlanAudience } from '../../models/plan.js'
import PaymentIntent, { type PayerType } from '../../models/paymentIntent.js'
import { createCheckout, verifyByReference } from './flutterwave.js'
import { applyVerifiedTransaction } from './settle.js'

/**
 * Starting a payment, without ever starting two.
 *
 * The rule this file exists for: a person who clicks Pay twice must not be
 * able to pay twice. Hosted checkout makes that easy to get wrong, because
 * each call to the provider opens a session that can be completed
 * independently -- two sessions means two chargeable pages, and a reader with
 * two tabs open can complete both.
 *
 * So an unfinished attempt is reused rather than replaced. The same reference,
 * the same session, the same amount, until it is either settled or old enough
 * that reusing it would be stranger than starting again.
 */

/**
 * Where the browser is sent back to, which is not one place.
 *
 * It was always `/billing/return`, whose copy says a plan is active and
 * everything it includes is available. Landing a book purchase there tells
 * somebody something false about their own money -- and the screen cannot
 * work out which it was on its own, because the provider's confirmation says
 * only whether a reference succeeded.
 */
function returnUrl(purpose: 'subscription' | 'book'): string {
  const base = (process.env.FRONTEND_URL ?? '').replace(/\/$/, '')
  return purpose === 'book' ? `${base}/marketplace/return` : `${base}/billing/return`
}

/**
 * How long one checkout session is offered before a fresh one is started.
 *
 * Long, deliberately. A short window does not close the old Flutterwave page
 * -- it stays payable -- so expiring our side early simply means two live
 * chargeable sessions instead of one.
 */
const INTENT_TTL_MINUTES = 6 * 60

export type StartResult =
  | {
      ok: true
      link: string
      txRef: string
      reused: boolean
      /**
       * Set only when the open checkout is for a plan other than the one asked
       * for, so the client can name the right one rather than the one that was
       * just clicked.
       */
      forPlanId?: string
    }
  | { ok: false; status: number; message: string }

/**
 * A plan's audience, said in payer terms.
 *
 * The two enums name the same party differently: a plan is sold to a
 * `'reader'`, and the person paying is a `'user'`. Comparing them directly
 * meant `'reader' !== 'user'` was always true and **every reader plan was
 * unbuyable** -- the request was refused with "that plan is not sold to this
 * kind of subscriber", which read like a configuration mistake rather than a
 * bug. Only community plans could ever be bought.
 *
 * Mapped here, once, rather than relying on two vocabularies happening to
 * agree. Nothing in the tests caught it because the tests used one word on
 * both sides; it took a real checkout against a real plan.
 */
function payerFor(audience: PlanAudience): PayerType {
  return audience === 'community' ? 'community' : 'user'
}

/** Unguessable, and carries no meaning -- a reference is not a secret store. */
function newTxRef(): string {
  return `rh_${crypto.randomBytes(16).toString('hex')}`
}

/**
 * Opens a checkout, or hands back the one already open.
 *
 * `subject` is who gets the benefit: the reader themselves, or the community
 * being paid for. `initiatedBy` is always a person, because a community cannot
 * click a button.
 */
export async function startCheckout(input: {
  planId: string
  payerType: PayerType
  subject: string
  initiatedBy: string
  customerEmail: string
  customerName?: string
}): Promise<StartResult> {
  if (!Types.ObjectId.isValid(input.planId)) {
    return { ok: false, status: 400, message: 'That plan could not be found' }
  }

  const plan = await Plan.findById(input.planId)
  if (!plan || !plan.active) {
    return { ok: false, status: 404, message: 'That plan is not available' }
  }
  /*
    The free tier is a row, not a product. It has no Flutterwave plan behind it
    and costs nothing, so a checkout against it would open a payment for zero
    and then wait forever for a webhook that cannot arrive. Refused by `kind`
    rather than by price, so a mispriced row cannot slip through.
  */
  if (plan.kind === 'free') {
    return { ok: false, status: 400, message: 'The free tier is not something to buy' }
  }
  if (payerFor(plan.audience) !== input.payerType) {
    // A community plan bought for a reader would grant against the wrong
    // subject and be impossible to reason about afterwards.
    return { ok: false, status: 400, message: 'That plan is not sold to this kind of subscriber' }
  }
  if (!plan.flwPlanId) {
    return {
      ok: false,
      status: 409,
      message: 'That plan is not finished being set up yet',
    }
  }

  /*
    An attempt already in flight.

    Reused rather than replaced, and the provider is not called again: the link
    it returned is still live, and asking for a second one is precisely how a
    double-click becomes a double charge.
  */
  const existing = await PaymentIntent.findOne({
    payerType: input.payerType,
    subject: input.subject,
    // Not 'subscription': an intent created before this field existed has no
    // `purpose`, and missing it here reopens the double-click hole this guard
    // is the whole point of.
    purpose: { $ne: 'book' },
    plan: plan._id,
    status: 'pending',
    expiresAt: { $gt: new Date() },
  }).sort({ createdAt: -1 })

  /*
    An attempt in flight for a DIFFERENT plan, which is the same danger.

    The guard above was keyed on the plan, so switching plan skipped it
    entirely: somebody who opened Monthly, did not pay, and came back for
    Yearly got a second live Flutterwave session beside the first. Both remain
    payable for the six hours an intent lives, and if both are paid the damage
    does not show up where anybody would look -- settlement finds the existing
    subscription and extends it, so there is one row in our database and two
    recurring enrollments at the provider. `flwSubscriptionId` holds one id,
    `linkFlutterwaveSubscription` returns early once it is set, and `cancelFor`
    can only stop what it can name. The other debits every month with nothing
    in the product able to stop it.

    So a subject may have exactly one open checkout at a time, and asking for
    another hands back the one they have. Refusing outright would be worse:
    somebody who genuinely changed their mind would be stuck for six hours
    with no way to pay at all. This way the money can always move, and it can
    only move once.

    Not a `findOneAndUpdate` with an upsert, because there is nothing to
    write: the only safe answer is the link that already exists.
  */
  const otherPlan = existing
    ? null
    : await PaymentIntent.findOne({
        payerType: input.payerType,
        subject: input.subject,
        /*
          Subscriptions only. One open checkout per subject is the rule for a
          plan, because a second plan for the same subject is the same
          purchase made twice. Books are not: buying two books at once is an
          ordinary afternoon, and without this a reader with a novel in their
          basket would be handed that link when they tried to subscribe.
        */
        purpose: { $ne: 'book' },
        status: 'pending',
        expiresAt: { $gt: new Date() },
        checkoutLink: { $exists: true },
      }).sort({ createdAt: -1 })

  if (otherPlan?.checkoutLink) {
    console.warn('[billing] a second plan was asked for while a checkout was open', {
      payerType: input.payerType,
      subject: input.subject,
      open: String(otherPlan.plan),
      asked: String(plan._id),
    })
    return {
      ok: true,
      link: otherPlan.checkoutLink,
      txRef: otherPlan.txRef,
      reused: true,
      /*
        Said plainly, because the client's resumed banner otherwise names the
        plan the person just clicked -- and this link is for the other one.
      */
      forPlanId: String(otherPlan.plan),
    }
  }

  if (existing?.checkoutLink) {
    /*
      The same page, not a new one.

      Flutterwave issues a fresh chargeable session on every call to
      /v3/payments, including for a reference it has seen before -- their
      documentation asks for a unique reference per transaction and offers no
      deduplication. Calling again to "reuse" an intent is therefore how a
      double click becomes two payable pages and two debits, which is exactly
      what this guard was written to prevent.
    */
    return { ok: true, link: existing.checkoutLink, txRef: existing.txRef, reused: true }
  }

  if (existing) {
    /*
      An intent with no link: the provider call never came back. Its reference
      may or may not have a session behind it, so it is left alone for the
      sweep to settle rather than being reused or replaced.
    */
    return {
      ok: false,
      status: 409,
      message:
        'A payment for this plan is already being set up. Give it a moment before trying again.',
    }
  }

  const txRef = newTxRef()
  const expiresAt = new Date(Date.now() + INTENT_TTL_MINUTES * 60_000)

  /*
    Written before the provider is called, never after.

    If the call times out we will not know whether a session exists -- but the
    reference will be on disk, so the sweep can ask Flutterwave about it. An
    intent created only on success would leave a charged customer with no
    record on our side at all.
  */
  const intent = await PaymentIntent.create({
    txRef,
    payerType: input.payerType,
    subject: new Types.ObjectId(input.subject),
    initiatedBy: new Types.ObjectId(input.initiatedBy),
    purpose: 'subscription',
    plan: plan._id,
    expectedAmountMinor: plan.amountMinor,
    currency: plan.currency,
    status: 'pending',
    expiresAt,
  })

  const created = await createCheckout({
    txRef,
    money: { amountMinor: plan.amountMinor, currency: plan.currency },
    customerEmail: input.customerEmail,
    customerName: input.customerName,
    redirectUrl: returnUrl('subscription'),
    paymentPlanId: plan.flwPlanId,
    meta: {
      txRef,
      payerType: input.payerType,
      subject: String(input.subject),
      purpose: 'subscription',
      planId: String(plan._id),
    },
  })

  if (!created.ok) {
    /*
      A failure we can read means nothing was started, so the intent is closed.
      An unknown one is left pending on purpose: the sweep will ask what became
      of it rather than us assuming nothing did.
    */
    if (created.kind === 'failed') {
      await PaymentIntent.updateOne(
        { _id: intent._id, status: 'pending' },
        { $set: { status: 'abandoned', failureReason: created.message } },
      )
      return { ok: false, status: 502, message: 'The payment could not be started' }
    }
    return {
      ok: false,
      status: 504,
      message: 'We could not reach the payment provider. Do not pay again -- check back shortly.',
    }
  }

  // Stored so a second click is sent back here rather than to a new session.
  await PaymentIntent.updateOne({ _id: intent._id }, { $set: { checkoutLink: created.data.link } })

  return { ok: true, link: created.data.link, txRef, reused: false }
}

/**
 * What became of a reference, asked of the provider.
 *
 * Used by the browser coming back from checkout and by the sweep. The redirect
 * carries a status in its query string which is simply ignored -- anyone can
 * type one, and believing it would hand out subscriptions to anybody who
 * guessed a reference.
 */
export async function resolveByReference(txRef: string): Promise<
  | { ok: true; status: 'granted' | 'already-granted' | 'pending' | 'rejected'; reason?: string }
  | { ok: false; message: string }
> {
  // Note for callers: `reason` is diagnostic and must not be returned to a
  // browser. It distinguishes "no such reference" from "paid too little",
  // which tells anyone holding a stray reference about someone else's payment.
  const found = await verifyByReference(txRef)

  if (!found.ok) {
    if (found.kind === 'unknown') {
      return { ok: true, status: 'pending', reason: 'Still checking with the provider' }
    }
    return { ok: true, status: 'pending', reason: 'No completed payment under that reference yet' }
  }

  const settled = await applyVerifiedTransaction(found.data, 'verify')
  switch (settled.outcome) {
    case 'granted':
      return { ok: true, status: 'granted' }
    case 'already-processed':
      return { ok: true, status: 'already-granted' }
    case 'pending':
    case 'unknown':
      return { ok: true, status: 'pending', reason: settled.reason }
    default:
      return { ok: true, status: 'rejected', reason: settled.reason }
  }
}

/**
 * Opens a checkout for one book.
 *
 * Deliberately a sibling of `startCheckout` rather than a branch inside it.
 * The two share a shape and almost none of their reasoning: a plan has an
 * audience, a payer who may be a community, and a rule that one subject may
 * only have one open checkout. A book has a price, a single buyer, and the
 * opposite rule -- two books at once is an ordinary afternoon. Folding them
 * together would mean a function whose every other line asks which it is.
 */
export async function startBookCheckout(input: {
  bookId: string
  buyer: string
  customerEmail: string
  customerName?: string
}): Promise<StartResult | { ok: false; status: number; message: string; owned?: true }> {
  const book = await Book.findOne({ _id: input.bookId, ...onSaleFilter })
    .select('title priceMinor currency authorProfile')
    .lean()

  /*
    404 for anything that is not an approved listing, which covers a book that
    does not exist, one still in review, one that was turned down and one that
    was withdrawn. Telling those apart would say more about a listing than its
    author has agreed to make public.
  */
  if (!book) return { ok: false, status: 404, message: 'That book is not for sale' }

  if (!Number.isInteger(book.priceMinor) || (book.priceMinor ?? 0) < 1) {
    return { ok: false, status: 409, message: 'That book has no price to charge' }
  }

  /*
    The currency is optional on a book and defaults to naira at the schema, so
    a row written before the field existed carries nothing. Refused rather
    than assumed: guessing a currency is guessing an amount, and the guess
    would be frozen onto the sale and paid out on.
  */
  if (!isSupportedCurrency(book.currency)) {
    return { ok: false, status: 409, message: 'That book has no currency set' }
  }
  const currency = book.currency

  /*
    Already bought, and the sale is the record.

    Checked before anything is opened, because the alternative is taking
    somebody's money for a second copy of a book they own -- which no refund
    policy makes acceptable and no amount of client-side care prevents, since
    the reader may simply have two tabs.
  */
  /*
    The author must still be verified at the moment the money moves.

    Verification can be withdrawn -- an administrator rejects a profile, or a
    pen-name change drops it back to pending -- and neither touches the books.
    So a rejected author's listings stayed on sale and stayed payable, which
    then froze a `BookSale` owing money to somebody the platform had just
    decided it could not vouch for. `getAuthor` already 404s their public page;
    this is the same decision applied where it costs something.
  */
  const author = await AuthorProfile.findById(book.authorProfile).select('status').lean()
  if (author?.status !== 'verified') {
    return { ok: false, status: 404, message: 'That book is not for sale' }
  }

  const owned = await BookSale.exists({ book: book._id, buyer: new Types.ObjectId(input.buyer) })
  if (owned) {
    return { ok: false, status: 409, message: 'This book is already in your library', owned: true }
  }

  /*
    An attempt already in flight FOR THIS BOOK. Per book, not per buyer: a
    reader buying two different books wants two sessions, and handing them the
    other book's link would sell them the wrong thing.
  */
  const existing = await PaymentIntent.findOne({
    purpose: 'book',
    subject: new Types.ObjectId(input.buyer),
    book: book._id,
    status: 'pending',
    expiresAt: { $gt: new Date() },
  }).sort({ createdAt: -1 })

  if (existing?.checkoutLink) {
    return { ok: true, link: existing.checkoutLink, txRef: existing.txRef, reused: true }
  }

  /*
    An intent with no link: the call to the provider never came back.

    The subscription path has had this branch from the start and the book path
    went without it, which was the more dangerous omission of the two. A
    timeout does not mean nothing happened -- Flutterwave may well have opened
    a payable session before the connection dropped, which is exactly why the
    unknown branch below tells the buyer not to pay again. Falling through
    here would hand them a second payable link on their next tap, for the same
    book, with the first one still live.

    Left pending for the sweep to resolve rather than reused or replaced.
  */
  if (existing) {
    return {
      ok: false,
      status: 409,
      message:
        'A payment for this book is already being set up. Give it a moment rather than starting another.',
    }
  }

  const txRef = `rh_bk_${crypto.randomUUID()}`
  const expiresAt = new Date(Date.now() + INTENT_TTL_MINUTES * 60_000)

  /*
    The price is frozen onto the intent, and the amount the provider reports is
    checked against it before anything is granted. An author editing their
    price while somebody is at the payment page must not change what that
    person is handed.
  */
  const intent = await PaymentIntent.create({
    txRef,
    payerType: 'user',
    purpose: 'book',
    subject: new Types.ObjectId(input.buyer),
    initiatedBy: new Types.ObjectId(input.buyer),
    book: book._id,
    expectedAmountMinor: book.priceMinor,
    currency,
    status: 'pending',
    expiresAt,
  })

  const created = await createCheckout({
    txRef,
    money: { amountMinor: book.priceMinor as number, currency },
    customerEmail: input.customerEmail,
    customerName: input.customerName,
    redirectUrl: returnUrl('book'),
    /*
      No `paymentPlanId`. That field is what makes Flutterwave enrol a
      recurring subscription, and a book is bought once -- passing a plan here
      would quietly start charging somebody every month for a novel.
    */
    meta: {
      txRef,
      purpose: 'book',
      subject: String(input.buyer),
      bookId: String(book._id),
    },
  })

  if (!created.ok) {
    if (created.kind === 'failed') {
      await PaymentIntent.updateOne(
        { _id: intent._id, status: 'pending' },
        { $set: { status: 'abandoned', failureReason: created.message } },
      )
      return { ok: false, status: 502, message: 'The payment could not be started' }
    }
    return {
      ok: false,
      status: 504,
      message: 'We could not reach the payment provider. Do not pay again -- check back shortly.',
    }
  }

  await PaymentIntent.updateOne({ _id: intent._id }, { $set: { checkoutLink: created.data.link } })

  return { ok: true, link: created.data.link, txRef, reused: false }
}
