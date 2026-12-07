import type { Request, Response } from 'express'
import { isValidObjectId } from 'mongoose'

import PaymentIntent from '../models/paymentIntent.js'
import User from '../models/User.js'
import Plan, { MONTHS_IN, tierLinkOf, type PlanAudience } from '../models/plan.js'

import Community from '../models/community.js'
import CommunityMember from '../models/communityMember.js'
import { resolveByReference, startCheckout } from '../services/billing/checkout.js'
import {
  allowanceFor,
  clientLimitsFor,
  entitlementsFor,
  subscriptionSummary,
} from '../services/billing/entitlements.js'
import { isSignedByFlutterwave } from '../services/billing/flutterwave.js'
import { cancelFor, onProviderCancellation } from '../services/billing/lifecycle.js'
import { audit, auditSystem } from '../services/audit.js'
import { acceptingPayments } from '../models/billingSwitch.js'
import Payment from '../models/payment.js'
import PaymentEvent from '../models/paymentEvent.js'
import {
  markEventProcessed,
  recordEvent,
  settleTransaction,
} from '../services/billing/settle.js'

/**
 * What a caller is told when something breaks.
 *
 * Never the underlying message. A Mongoose cast error names models and schema
 * paths, and a driver error fingerprints the stack -- all of it free
 * reconnaissance. The real error goes to the log, where it is useful and not
 * readable by whoever sent the request.
 */
function serverError(res: Response, where: string, error: unknown) {
  console.error(`[billing] ${where}`, error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

/* ------------------------------------------------------------------ plans */

/** What a buyer may choose from. Archived plans are not offered. */
export const listPlans = async (req: Request, res: Response) => {
  try {
    const audience = param(req.query.audience) || 'reader'
    if (!['reader', 'community'].includes(audience)) {
      return res.status(400).json({ message: 'Unknown audience' })
    }

    const plans = await Plan.find({
      audience: audience as PlanAudience,
      active: true,
      flwPlanId: { $exists: true },
    })
      // `audience` included: without it a client cannot tell a reader plan from
      // a community one, so it cannot show the right list or send the right
      // payerType -- and sending the wrong one is refused.
      /*
        `yearlyOf` included, because a tier sold both ways is two rows with
        the same name and a client that cannot tell them apart shows the same
        plan twice with no sign they are the same thing. It is what lets a
        screen put the year beside the month instead of beneath it.
      */
      .select(
        'name description audience interval amountMinor currency entitlements yearlyOf sameTierAs yearlyDiscountBps',
      )
      .sort({ amountMinor: 1 })
      .lean()

    /*
      What a year saves, worked out here.

      A screen wants to say "save 1,800 a year", and the only safe place to
      subtract two prices is the side that charges them. Sending the monthly
      figure and letting the browser do it is how an advertised saving and a
      charged amount drift apart -- and the browser cannot even see the
      monthly plan when its own tier is the only one in view.
    */
    const monthlyById = new Map(
      plans.filter((plan) => plan.interval === 'monthly').map((plan) => [String(plan._id), plan]),
    )

    const withSavings = plans.map((plan) => {
      /*
        Any period longer than a month, not only a year.

        A quarterly plan is the same tier bought three months at a time and
        saves money in exactly the same way, and this only ever looked at
        yearly rows -- so the one period in the middle was the one with
        nothing to show for itself. The link is read through `tierLinkOf`
        because it is written as `sameTierAs` now and as `yearlyOf` before.
      */
      if (plan.interval === 'monthly') return plan

      const link = tierLinkOf(plan)
      if (!link) return plan

      const monthly = monthlyById.get(String(link))
      if (!monthly || monthly.currency !== plan.currency) return plan

      const fullMinor = monthly.amountMinor * MONTHS_IN[plan.interval]
      return {
        ...plan,
        /*
          What the same months would have cost paid monthly, and the
          difference. Both sent whole so nothing downstream has to recompute
          either -- a saving worked out in a browser drifts from the amount
          actually charged the moment one of the two prices changes, and an
          advertised saving that does not match the receipt is worse than no
          saving shown at all.

          `monthlyMinor` goes with them so a client can say "two months free"
          without dividing by a price it cannot see: the monthly row may not
          be in view at all when a single tier is on screen.
        */
        fullMinor,
        savingMinor: Math.max(0, fullMinor - plan.amountMinor),
        monthlyMinor: monthly.amountMinor,
      }
    })

    return res.json(withSavings)
  } catch (error) {
    return serverError(res, 'request failed', error)
  }
}

/* --------------------------------------------------------------- checkout */

/**
 * Opens a checkout for the caller, or for a community they may pay for.
 *
 * Who may pay for a community is deliberately narrow: an owner. Paying is a
 * commitment on the community's behalf and the owner is the one who holds it.
 */
export const beginCheckout = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    /*
      The switch, checked before anything else costs anything.

      Only new checkouts stop. Renewals already enrolled at the provider carry
      on, the sweep keeps settling what was taken moments earlier, and
      cancelling stays available throughout -- the one thing worse than being
      unable to pay is being unable to stop paying.
    */
    const switchState = await acceptingPayments()
    if (!switchState.on) {
      return res.status(503).json({
        message:
          switchState.message ||
          'Payments are paused at the moment. Nothing has been charged -- please try again shortly.',
        paused: true,
      })
    }

    const planId = param(req.body?.planId)
    const payerType = param(req.body?.payerType) || 'user'
    if (!['user', 'community'].includes(payerType)) {
      return res.status(400).json({ message: 'Unknown payer' })
    }

    const user = await User.findById(req.user.id).select('email username').lean()
    if (!user?.email) {
      return res.status(400).json({ message: 'Your account needs an email address first' })
    }

    let subject = req.user.id

    if (payerType === 'community') {
      subject = param(req.body?.communityId)
      const membership = await CommunityMember.findOne({
        community: subject,
        user: req.user.id,
      })
        .select('role')
        .lean()

      if (membership?.role !== 'owner') {
        return res.status(403).json({ message: 'Only the owner can subscribe a community' })
      }
    }

    const started = await startCheckout({
      planId,
      payerType: payerType as 'user' | 'community',
      subject,
      initiatedBy: req.user.id,
      customerEmail: user.email,
      customerName: user.username,
    })

    if (!started.ok) return res.status(started.status).json({ message: started.message })

    /*
      Recorded even when an existing session is handed back.

      A reader clicking Pay five times produces one charge and five entries,
      and the five are the evidence when somebody insists they were billed
      repeatedly. The reference ties the entry to the money.
    */
    await audit(req, {
      category: 'money',
      action: 'checkout.started',
      target: { type: 'plan', id: planId },
      metadata: { txRef: started.txRef, reused: started.reused, payerType, subject },
    })

    return res.json({
      link: started.link,
      txRef: started.txRef,
      reused: started.reused,
      // Present only when the open checkout is for a different plan than the
      // one just asked for. The client needs it to name the right plan.
      ...(started.forPlanId ? { forPlanId: started.forPlanId } : {}),
    })
  } catch (error) {
    return serverError(res, 'request failed', error)
  }
}

/**
 * Where the browser lands after checkout.
 *
 * The query string Flutterwave appends is ignored entirely. It is attacker
 * controlled -- anyone can open this URL with `status=successful` -- so the
 * reference is taken and the provider is asked what really happened.
 */
export const confirmCheckout = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const txRef = param(req.query.tx_ref) || param(req.body?.txRef)
    if (!txRef) return res.status(400).json({ message: 'No payment reference' })

    /*
      The caller must own the reference.

      Without this, any signed-in account could ask about any reference it came
      across -- in a screenshot, a support ticket, a Referer header -- and learn
      a stranger's payment state. It also made every request an authenticated
      call to Flutterwave under our secret key, so a loop could exhaust the
      provider rate limit that reconciliation depends on.
    */
    const intent = await PaymentIntent.findOne({ txRef }).select('initiatedBy').lean()
    if (!intent || String(intent.initiatedBy) !== req.user.id) {
      return res.status(404).json({ message: 'No payment found under that reference' })
    }

    const resolved = await resolveByReference(txRef)
    if (!resolved.ok) return res.status(502).json({ message: 'Could not reach the payment provider' })

    // The status, never the reason: the reason distinguishes failure modes and
    // is diagnostic, not something a browser needs.
    return res.json({ status: resolved.status })
  } catch (error) {
    return serverError(res, 'request failed', error)
  }
}

/* --------------------------------------------------------------- webhook */

/**
 * Flutterwave's notifications.
 *
 * Unauthenticated by necessity -- it is called by a machine that has no session
 * -- and so gated entirely on the shared secret in `verif-hash`. A request that
 * does not carry it is dropped without a word: a 401 with a message is a
 * free oracle for anyone probing the endpoint.
 *
 * Answers 200 as soon as the event is safely written down, before acting on it.
 * Flutterwave retries anything that is not a 2xx, and retrying is how one
 * payment becomes two attempts to honour it -- the write is the durable part,
 * and the unique key on it is what makes a retry harmless anyway.
 */
export const flutterwaveWebhook = async (req: Request, res: Response) => {
  try {
    if (!isSignedByFlutterwave(req.header('verif-hash'))) {
      return res.status(401).end()
    }

    /*
      Flutterwave sends two different shapes, and we had only ever handled one.

      The documented v3 shape wraps everything: { event, data: { id, tx_ref } }.
      What actually arrives for a card charge is flat and camelCased, with no
      event field at all:

        { id, txRef, flwRef, status, amount, currency, customer, ... }

      Reading only the first shape meant every real delivery was filed as
      "malformed", nothing settled from it, and every payment waited for the
      reconciliation sweep instead. That is survivable -- the sweep is why the
      first live payment was honoured at all -- but it makes every customer
      wait up to five minutes for access they have paid for.

      Normalised here rather than guessed at per field, so both shapes produce
      the same three values the rest of this handler needs.
    */
    const raw = req.body as Record<string, unknown>
    const nested = (raw?.data ?? {}) as Record<string, unknown>
    const flat = raw ?? {}

    const pick = <T,>(...candidates: unknown[]): T | undefined =>
      candidates.find((v) => v !== undefined && v !== null && v !== '') as T | undefined

    const transactionId = pick<number | string>(nested.id, flat.id)
    const txRef = pick<string>(nested.tx_ref, flat.tx_ref, flat.txRef, nested.txRef)

    /*
      The flat shape carries no event name. A charge is what it is, so the
      status stands in -- it is what the dedupe key needs to tell a failed
      attempt from the successful retry that follows it.
    */
    const flatStatus = pick<string>(flat.status, nested.status)
    const eventType =
      pick<string>(raw?.event, (raw as { 'event.type'?: string })?.['event.type']) ??
      (transactionId ? `charge.${String(flatStatus ?? 'unknown')}` : 'unknown')

    const body = { event: eventType, data: { ...flat, ...nested } } as {
      event?: string
      data?: {
        id?: number | string
        tx_ref?: string
        status?: string
        customer?: { email?: string; customer_email?: string }
      }
    }

    /*
      A subscription ending, from the provider's side.

      Two things arrive here: somebody cancelled through Flutterwave rather
      than through us, and Flutterwave giving up after three consecutive failed
      renewals. Either way the debits have stopped, and a subscription we go on
      treating as live is one we would keep renewing in our own records while
      no money arrives.

      Handled before the `charge.` filter below, because `data.id` on these is a
      *subscription* id -- recording it as a transaction id would collide with a
      real transaction and poison the dedupe index.
    */
    if (eventType.startsWith('subscription.')) {
      const email = body?.data?.customer?.email ?? body?.data?.customer?.customer_email
      const subscriptionId = transactionId ? String(transactionId) : undefined

      await recordEvent({
        dedupeKey: `${eventType}:sub:${subscriptionId ?? email ?? 'none'}`,
        source: 'webhook',
        eventType,
        payload: body,
      })

      if (/cancel|deactivat|complet/i.test(eventType)) {
        const stopped = await onProviderCancellation({
          flwSubscriptionId: subscriptionId,
          customerEmail: email,
        })
        if (!stopped) {
          console.warn('[billing] a provider cancellation matched no subscription', {
            eventType,
            subscriptionId,
          })
        }
      }

      return res.status(200).end()
    }

    if (!transactionId) {
      // Nothing to verify. Recorded so it is visible, then accepted so it is
      // not retried forever.
      /*
        Keyed on the event rather than the clock. A unique-by-construction key
        let anyone holding the shared secret write an unbounded number of rows
        with an uncapped payload.
      */
      await recordEvent({
        dedupeKey: `malformed:${eventType}:${txRef ?? 'none'}`,
        source: 'webhook',
        eventType,
        txRef,
        payload: body,
      })
      return res.status(200).end()
    }

    /*
      Keyed on the event and the transaction, which is what actually has to be
      unique. A redelivery of the same thing loses to the index and is not
      processed a second time.
    */
    /*
      The key carries the status as well as the transaction.

      Flutterwave sends `failed` and then `successful` for one transaction when
      a second card attempt works. Keyed on the id alone, the success would be
      discarded as a replay of the failure and the customer charged for nothing.
    */
    const status = String(flatStatus ?? 'unknown')
    const dedupeKey = `${eventType}:${transactionId}:${status}`

    const first = await recordEvent({
      dedupeKey,
      source: 'webhook',
      eventType,
      txRef,
      flwTransactionId: String(transactionId),
      payload: body,
    })

    if (!first) {
      // Already handled. 200 so Flutterwave stops retrying.
      return res.status(200).end()
    }

    /*
      Money going back the other way.

      Refunds and chargebacks used to be recorded and dropped, which meant a
      reversal left no mark on the payment it reversed -- somebody could buy a
      book, charge it back, keep the copy, and the only trace was an event row
      nobody reads.

      Flagged and left alone, on purpose. Nothing here un-grants: the copy
      stays, the sale still says what the author was owed, and a subscription
      keeps what it was given. Revoking automatically would let a provider's
      retry, a partial refund or a mistaken dispute take a book off somebody's
      shelf, and the money has already moved whatever we do. A person decides.
    */
    if (REVERSAL_EVENTS.some((prefix) => eventType.startsWith(prefix))) {
      await flagDisputedPayment({
        flwTransactionId: String(transactionId),
        eventType,
        note: typeof body?.data?.status === 'string' ? body.data.status : undefined,
      })
      await markEventProcessed(dedupeKey)
      return res.status(200).end()
    }

    if (!eventType.startsWith('charge.')) {
      await markEventProcessed(dedupeKey)
      return res.status(200).end()
    }

    const settled = await settleTransaction(String(transactionId), 'webhook')

    /*
      A transient failure is answered with a 500 so Flutterwave retries.

      Returning 200 before the work succeeded, as this used to, meant the
      dedupe row blocked every redelivery while nothing had actually been
      honoured -- the retry budget spent on an event that was then dropped
      forever. The row is cleared so the retry is not mistaken for a replay.
    */
    if (settled.outcome === 'unknown') {
      await PaymentEvent.deleteOne({ dedupeKey })
      return res.status(500).end()
    }

    await markEventProcessed(
      dedupeKey,
      settled.outcome === 'rejected' ? settled.reason : undefined,
    )

    if (settled.outcome === 'rejected') {
      console.warn('[billing] webhook not honoured', { eventType, transactionId })
    }

    return res.status(200).end()
  } catch (error) {
    console.error('[billing] webhook blew up', error)
    /*
      500, not 200. An unexpected throw means nothing was honoured, and
      Flutterwave retrying is the only thing that will get it looked at again.
    */
    if (!res.headersSent) res.status(500).end()
  }
}

/**
 * The event names that mean money is going back.
 *
 * Matched by prefix because providers add suffixes -- `refund.completed`,
 * `chargeback.created`, `dispute.opened` -- and a new one appearing should
 * raise the flag rather than be silently dropped for not matching a list
 * somebody wrote in 2026.
 */
const REVERSAL_EVENTS = ['refund', 'chargeback', 'dispute', 'reversal'] as const

/**
 * Marks a payment as disputed. Changes nothing else, deliberately.
 *
 * Never throws into the webhook: a reversal we failed to record must not make
 * us answer 500 and have the provider retry forever. Loud in the log and in
 * the audit trail, because this is money leaving and somebody has to look.
 */
async function flagDisputedPayment(input: {
  flwTransactionId: string
  eventType: string
  note?: string
}): Promise<void> {
  try {
    const payment = await Payment.findOneAndUpdate(
      { flwTransactionId: input.flwTransactionId },
      {
        $set: {
          disputedAt: new Date(),
          disputeKind: input.eventType.slice(0, 80),
          ...(input.note ? { disputeNote: input.note.slice(0, 500) } : {}),
        },
      },
      { new: true },
    )

    if (!payment) {
      console.warn('[billing] REVERSAL for a transaction we have no payment for', {
        flwTransactionId: input.flwTransactionId,
        eventType: input.eventType,
      })
      return
    }

    console.warn('[billing] REVERSAL FLAGGED -- a human needs to decide', {
      payment: String(payment._id),
      purpose: payment.purpose,
      subject: String(payment.subject),
      amountMinor: payment.amountMinor,
      eventType: input.eventType,
    })

    await auditSystem({
      category: 'money',
      action: 'payment.disputed',
      target: { type: 'payment', id: String(payment._id) },
      metadata: {
        eventType: input.eventType,
        purpose: payment.purpose,
        subject: String(payment.subject),
        book: payment.book ? String(payment.book) : undefined,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        note: input.note,
        /* Said in the entry itself, so nobody reading it later assumes the
           system already dealt with it. */
        action: 'flagged only -- nothing was revoked',
      },
    })
  } catch (error) {
    console.error('[billing] could not flag a reversal', error)
  }
}

/* ---------------------------------------------------------- what I have */

export const myBilling = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    /*
      Whose billing is being asked about.

      This only ever answered for the caller, which left the community half of
      the system unreadable: `beginCheckout` and `cancelMySubscription` both
      take a community, the gates weigh three features against one, and
      nothing could tell a client whether a community was subscribed, on what,
      or until when. A screen that cannot read a standing cannot offer to fix
      it, which is why the community pages had no offer on them at all.

      Membership is the gate, not ownership. Being refused a reading group is
      something any member can run into, and "this community is at its limit"
      is the answer they need -- the difference ownership makes is whether
      there is a button under it, and that is the client's to decide.
    */
    const payerType = param(req.query.payerType) || 'user'
    if (!['user', 'community'].includes(payerType)) {
      return res.status(400).json({ message: 'Unknown payer' })
    }

    let context = { subjectType: 'user' as 'user' | 'community', subject: req.user.id }
    let communityRole: string | undefined

    if (payerType === 'community') {
      const communityId = param(req.query.communityId)
      if (!isValidObjectId(communityId)) {
        return res.status(400).json({ message: 'Invalid community id' })
      }

      const membership = await CommunityMember.findOne({
        community: communityId,
        user: req.user.id,
      })
        // `community` as well as the role, because the id echoed back is taken
        // from this document rather than from the query string. Selecting only
        // the role left it undefined, `String(undefined)` made the subject the
        // literal "undefined", and the first query to cast it threw -- a 500 on
        // every community read, which no build or typecheck can see.
        .select('role community')
        .lean()

      /*
        404 rather than 403, matching how the rest of the community API treats
        a stranger: whether a community exists is not something to confirm to
        somebody who is not in it.
      */
      if (!membership) return res.status(404).json({ message: 'Community not found' })

      communityRole = membership.role
      // The id as Mongo holds it, not as the caller spelled it. `isValidObjectId`
      // accepts either case, and the client is asked to check this echo against
      // what it sent -- so echoing their spelling back would have it reject its
      // own answer the moment the two came from different places.
      context = { subjectType: 'community', subject: String(membership.community) }
    }

    const [summary, entitlements, clientLimits] = await Promise.all([
      subscriptionSummary(context),
      entitlementsFor(context),
      clientLimitsFor(context),
    ])

    /*
      The one number this endpoint exists to make sayable.

      Without it a screen can describe a plan and still cannot answer "why can
      we not start another group?" except by trying and reading the 402 --
      which is exactly the state the endpoint was added to fix. The ceiling
      and the count come from the same places the gate itself reads, so the
      page says the number the refusal would say.

      `null` for the ceiling means no limit, and the client has `atCapacity`
      for the comparison, because `3 >= null` is true.
    */
    const usage =
      context.subjectType === 'community'
        ? {
            groups: (await Community.findById(context.subject).select('groupCount').lean())
              ?.groupCount ?? 0,
            groupCeiling: await allowanceFor(context, 'communities.unlimitedGroups'),
          }
        : undefined

    /*
      `clientLimits` is the part the server cannot enforce.

      Sent separately from `entitlements` so a client cannot mistake one for
      the other: everything in `entitlements` is already enforced here, and
      everything in `clientLimits` is a number the client is trusted to honour.
    */
    /*
      A member may see the standing. Only the owner sees the money.

      Membership is the right gate for "is this community at its limit?" --
      any member can run into that and needs the answer. It is the wrong gate
      for what the owner pays, whether their card is failing right now, and
      whether they have cancelled without telling anybody. A community with an
      open join policy admits a stranger instantly, and a minute later they
      would have read all three.

      So everyone gets the shape of it and the owner gets the rest. The rest
      of the community API is stricter about less: the invite code is withheld
      from anybody who cannot invite.
    */
    const isOwner = communityRole === 'owner'
    const visibleSummary =
      context.subjectType === 'community' && !isOwner
        ? {
            subscribed: summary.subscribed,
            standing: summary.standing,
            currentPeriodEnd: summary.currentPeriodEnd,
          }
        : summary

    return res.json({
      subscription: visibleSummary,
      entitlements,
      clientLimits,
      /*
        Echoed so a cached client answer cannot be mistaken for a different
        subject's. The billing summary is cached per session on the web, and
        one shape serving both the reader and every community they are in is
        exactly the arrangement where the wrong standing gets shown.
      */
      subjectType: context.subjectType,
      subjectId: String(context.subject),
      ...(context.subjectType === 'community' ? { canManage: isOwner, usage } : {}),
    })
  } catch (error) {
    return serverError(res, 'request failed', error)
  }
}

/* ------------------------------------------------------------- cancelling */

/**
 * Stops a renewal.
 *
 * The paid period is kept: cancelling ends the *charging*, not the thing that
 * was already bought. A community can only be cancelled by its owner, the same
 * person who could commit it to the payment in the first place.
 */
export const cancelMySubscription = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const payerType = param(req.body?.payerType) || 'user'
    if (!['user', 'community'].includes(payerType)) {
      return res.status(400).json({ message: 'Unknown payer' })
    }

    let subject = req.user.id

    if (payerType === 'community') {
      subject = param(req.body?.communityId)
      const membership = await CommunityMember.findOne({
        community: subject,
        user: req.user.id,
      })
        .select('role')
        .lean()

      if (membership?.role !== 'owner') {
        return res.status(403).json({ message: 'Only the owner can cancel a community plan' })
      }
    }

    const cancelled = await cancelFor({
      subjectType: payerType as 'user' | 'community',
      subject,
    })

    if (!cancelled.ok) {
      return res.status(cancelled.status).json({ message: cancelled.message })
    }

    await audit(req, {
      category: 'money',
      action: 'subscription.cancelled',
      target: { type: payerType, id: subject },
      metadata: { accessUntil: cancelled.accessUntil },
    })

    return res.json({
      status: 'cancelling',
      accessUntil: cancelled.accessUntil,
      message: 'Your plan will not renew. You keep everything until the period ends.',
    })
  } catch (error) {
    return serverError(res, 'request failed', error)
  }
}
