import Payment from '../../models/payment.js'
import Plan from '../../models/plan.js'
import Subscription, { type ISubscription } from '../../models/subscription.js'
import { cancelSubscription, listSubscriptions } from './flutterwave.js'
import { announceCancellation } from './notify.js'

/**
 * Stopping, and being stopped.
 *
 * This exists because the first version of this integration enrolled a card in
 * a recurring debit and then had no way to stop it. Flutterwave's subscription
 * id was never stored, the cancel call had no callers, and the webhook that
 * announces a cancellation was ignored -- so a subscriber could be billed every
 * month forever, and neither they nor an administrator could do anything about
 * it. Taking money with no exit is worse than any of the bugs that sat beside
 * it, and it shipped in the same file that claimed to be careful.
 *
 * Two rules here:
 *
 *   Cancelling stops the *money*, not the access. Somebody who has paid to the
 *   end of the month keeps the month. Ending it early would be charging for
 *   time and then taking it back.
 *
 *   The provider is the authority on whether the debits have actually stopped.
 *   Our own row saying `cancelling` is a claim; the card not being charged
 *   again is the fact, so a cancellation that the provider refuses is surfaced
 *   rather than quietly recorded as done.
 */

/**
 * Finds and stores the Flutterwave subscription behind a payment.
 *
 * Flutterwave does not return a subscription id on the charge, so it is looked
 * up by the customer's email afterwards. Without it there is nothing to cancel
 * later, which is precisely the hole this closes.
 */
export async function linkFlutterwaveSubscription(
  subscription: ISubscription,
  customerEmail: string | undefined,
): Promise<void> {
  if (subscription.flwSubscriptionId) return

  /*
    The plan is the identifier we can always supply, because we created it.
    Email is the better filter when it matches, but Flutterwave bills under a
    masked address of its own, so it often does not.
  */
  const plan = await Plan.findById(subscription.plan).select('flwPlanId').lean()
  const planId = plan?.flwPlanId

  if (!customerEmail && !planId) return

  const found = await listSubscriptions({ email: customerEmail, planId })
  if (!found.ok) {
    // Not fatal: the sweep tries again, and the subscription works meanwhile.
    console.warn('[billing] could not reach the provider for subscriptions', {
      planId,
      reason: found.message,
    })
    return
  }

  const rows = Array.isArray(found.data) ? found.data : []
  const isLive = (c: { status?: string }) => String(c.status).toLowerCase() === 'active'

  /*
    Prefer an exact customer match, then fall back to the only live
    subscription on this plan. Narrowing by plan first is what makes that
    fallback safe: it cannot pick up somebody else's subscription to a
    different plan, and where a plan has exactly one live subscription there
    is nothing to confuse it with.
  */
  const byEmail = customerEmail
    ? rows.find(
        (c) =>
          isLive(c) &&
          String(c.customer?.customer_email ?? '').toLowerCase() === customerEmail.toLowerCase(),
      )
    : undefined

  const onPlan = rows.filter(isLive)
  const live = byEmail ?? (onPlan.length === 1 ? onPlan[0] : undefined)

  if (!live?.id) {
    console.warn('[billing] no single live provider subscription to link yet', {
      planId,
      liveCandidates: onPlan.length,
    })
    return
  }

  await Subscription.updateOne(
    { _id: subscription._id, flwSubscriptionId: { $exists: false } },
    {
      $set: {
        flwSubscriptionId: String(live.id),
        // Whatever address the provider actually bills, so a later lookup can
        // match on it directly instead of guessing again.
        ...(live.customer?.customer_email || customerEmail
          ? { flwCustomerEmail: live.customer?.customer_email ?? customerEmail }
          : {}),
      },
    },
  )
}

/** Subscriptions we are billing but cannot stop. Run by the sweep. */
export async function linkMissingSubscriptions(limit = 25): Promise<number> {
  const unlinked = await Subscription.find({
    status: { $in: ['active', 'past_due'] },
    flwSubscriptionId: { $exists: false },
  })
    .limit(limit)
    .sort({ createdAt: 1 })

  let linked = 0
  for (const subscription of unlinked) {
    const email =
      subscription.flwCustomerEmail ??
      (
        await Payment.findOne({
          subjectType: subscription.subjectType,
          subject: subscription.subject,
          customerEmail: { $exists: true },
        })
          .sort({ paidAt: -1 })
          .select('customerEmail')
          .lean()
      )?.customerEmail

    await linkFlutterwaveSubscription(subscription, email ?? undefined)
    const after = await Subscription.findById(subscription._id).select('flwSubscriptionId').lean()
    if (after?.flwSubscriptionId) linked += 1
  }
  return linked
}

export type CancelResult =
  | { ok: true; accessUntil: Date }
  | { ok: false; status: number; message: string }

/**
 * Stops the recurring debit, and leaves the paid period alone.
 *
 * Told to Flutterwave first. If they refuse, nothing is recorded -- a row
 * saying `cancelling` while the card is still being charged every month is a
 * lie that nobody would notice until the next statement.
 */
export async function cancelFor(input: {
  subjectType: 'user' | 'community'
  subject: string
}): Promise<CancelResult> {
  const subscription = await Subscription.findOne({
    subjectType: input.subjectType,
    subject: input.subject,
    status: { $in: ['active', 'past_due'] },
  })

  if (!subscription) {
    return { ok: false, status: 404, message: 'There is no subscription to cancel' }
  }

  if (!subscription.flwSubscriptionId) {
    // One last look before giving up, in case the link was never made.
    const email =
      subscription.flwCustomerEmail ??
      (
        await Payment.findOne({
          subjectType: subscription.subjectType,
          subject: subscription.subject,
          customerEmail: { $exists: true },
        })
          .sort({ paidAt: -1 })
          .select('customerEmail')
          .lean()
      )?.customerEmail

    await linkFlutterwaveSubscription(subscription, email ?? undefined)
    const refreshed = await Subscription.findById(subscription._id)
      .select('flwSubscriptionId')
      .lean()
    if (!refreshed?.flwSubscriptionId) {
      /*
        We are billing somebody and cannot stop it ourselves. Said plainly,
        and loudly in the log, rather than pretending the cancellation worked.
      */
      console.error('[billing] CANNOT STOP A RECURRING DEBIT -- needs manual cancellation', {
        subscription: String(subscription._id),
        email: subscription.flwCustomerEmail,
      })
      return {
        ok: false,
        status: 502,
        message:
          'We could not stop the renewal automatically. Our team has been alerted and will stop it for you.',
      }
    }
    subscription.flwSubscriptionId = refreshed.flwSubscriptionId
  }

  const stopped = await cancelSubscription(subscription.flwSubscriptionId)
  if (!stopped.ok) {
    return {
      ok: false,
      status: 502,
      message: 'The payment provider would not stop the renewal. Please try again shortly.',
    }
  }

  subscription.status = 'cancelling'
  subscription.cancelledAt = new Date()
  await subscription.save()

  // Said plainly, because somebody who cancels and cannot tell whether they
  // still have access will write in to ask.
  await announceCancellation({
    subjectType: input.subjectType,
    subject: input.subject,
    accessUntil: subscription.currentPeriodEnd,
  })

  return { ok: true, accessUntil: subscription.currentPeriodEnd }
}

/**
 * Flutterwave telling us a subscription has ended.
 *
 * It sends this both when somebody cancels and when it gives up after three
 * consecutive failed charges. Either way the money has stopped, so the paid
 * period is honoured and nothing is renewed after it.
 */
export async function onProviderCancellation(input: {
  flwSubscriptionId?: string
  customerEmail?: string
}): Promise<boolean> {
  const query = input.flwSubscriptionId
    ? { flwSubscriptionId: String(input.flwSubscriptionId) }
    : input.customerEmail
      ? { flwCustomerEmail: input.customerEmail }
      : null

  if (!query) return false

  const result = await Subscription.updateMany(
    { ...query, status: { $in: ['active', 'past_due'] } },
    { $set: { status: 'cancelling', cancelledAt: new Date() } },
  )
  return result.modifiedCount > 0
}
