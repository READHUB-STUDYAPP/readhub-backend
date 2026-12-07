import { formatMoney, type CurrencyCode } from '../../models/money.js'
import CommunityMember from '../../models/communityMember.js'
import User from '../../models/User.js'
import { sendEmail } from '../email.js'
import { notify } from '../notification.service.js'
import {
  cancellationEmail,
  paymentProblemEmail,
  receiptEmail,
  renewalDueEmail,
} from './emails.js'

/**
 * Telling somebody their money arrived.
 *
 * There was nothing here at all, which the first live payment made obvious:
 * the webhook could not be read, the reconciliation sweep honoured the payment
 * fifty-five seconds later, and in between the reader had paid ₦500 and been
 * shown nothing. Access appeared eventually and silently. Somebody in that
 * position does not wait patiently -- they pay again, which is the one outcome
 * the whole idempotency design exists to prevent.
 *
 * Two channels, deliberately. The in-app notification is how a reader already
 * hears about everything else; the email is the receipt, and a receipt is the
 * thing people go looking for weeks later when they want to know what they are
 * being charged for.
 *
 * Nothing here can fail the payment. `notify` already swallows its own errors,
 * and the email is awaited only so a failure is logged rather than lost -- the
 * money has moved either way, and refusing to record that because an email
 * bounced would be absurd.
 */

/** Who to tell. A community's bill is its owner's business. */
async function recipientsFor(
  subjectType: 'user' | 'community',
  subject: string,
): Promise<{ id: string; email?: string; name?: string }[]> {
  if (subjectType === 'user') {
    const user = await User.findById(subject).select('email username').lean()
    return user ? [{ id: String(subject), email: user.email, name: user.username }] : []
  }

  /*
    Owners only, not every admin. A renewal notice is about money somebody is
    personally responsible for, and sending it to everyone who can moderate a
    community turns a receipt into noise for people who cannot act on it.
  */
  const owners = await CommunityMember.find({ community: subject, role: 'owner' })
    .populate('user', 'email username')
    .lean()

  const out: { id: string; email?: string; name?: string }[] = []
  for (const member of owners) {
    const user = member.user as unknown as { _id?: unknown; email?: string; username?: string }
    if (!user?._id) continue
    out.push({ id: String(user._id), email: user.email, name: user.username })
  }
  return out
}

/** A payment landed and access has been granted. */
export async function announcePayment(input: {
  subjectType: 'user' | 'community'
  subject: string
  planName: string
  amountMinor: number
  currency: CurrencyCode
  renewsOn: Date
  kind: 'initial' | 'renewal'
  /** Ties the notice to the charge, so a retry cannot announce it twice. */
  flwTransactionId: string
}): Promise<void> {
  try {
    const people = await recipientsFor(input.subjectType, input.subject)
    const amount = formatMoney({ amountMinor: input.amountMinor, currency: input.currency })

    for (const person of people) {
      await notify({
        user: person.id,
        type: input.kind === 'renewal' ? 'SUBSCRIPTION_RENEWED' : 'PAYMENT_SUCCESSFUL',
        category: 'system',
        title: input.kind === 'renewal' ? 'Your plan renewed' : 'Payment received',
        message:
          input.kind === 'renewal'
            ? `${input.planName} renewed for ${amount}.`
            : `${input.planName} is active. You paid ${amount}.`,
        actionRoute: '/profile/settings',
        // Keyed on the charge, so a webhook and the sweep both arriving at the
        // same payment cannot tell the same person about it twice.
        dedupeKey: `payment:${input.flwTransactionId}:${person.id}`,
      })

      if (!person.email) continue

      const sent = await sendEmail({
        to: person.email,
        ...receiptEmail({ ...input, name: person.name }),
      })

      if (!sent.success) {
        console.warn('[billing] receipt email did not send', { to: person.email })
      }
    }
  } catch (error) {
    // The money has moved and access is granted. Failing to say so is bad;
    // undoing it because we could not say so would be worse.
    console.error('[billing] could not announce a payment', error)
  }
}

/** A renewal did not land and the subscription is running on grace. */
export async function announcePaymentProblem(input: {
  subjectType: 'user' | 'community'
  subject: string
  planName?: string
  graceUntil?: Date
}): Promise<void> {
  try {
    const people = await recipientsFor(input.subjectType, input.subject)
    const until = input.graceUntil
      ? input.graceUntil.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })
      : null

    for (const person of people) {
      await notify({
        user: person.id,
        type: 'PAYMENT_PROBLEM',
        category: 'system',
        // Higher than a receipt: this one is actionable and time-limited.
        priority: 'high',
        title: 'We could not take your payment',
        message: until
          ? `Your plan did not renew. You keep everything until ${until} — update your card to stay subscribed.`
          : 'Your plan did not renew. Update your card to stay subscribed.',
        actionRoute: '/profile/settings',
        dedupeKey: `payment-problem:${input.subject}:${until ?? 'none'}`,
      })

      if (!person.email) continue

      /*
        Sent here rather than through `notify`'s email channel, for the same
        reason the receipt is: `notify` defaults to in-app and push, and its
        email is the generic notification body. This one needs the deadline in
        bold and a button that goes straight to the card.

        No double send. Nothing above asks for the email channel, so this is
        the only email this event produces -- which is worth stating, because
        a second, parallel email is precisely the bug the notification service
        carries a warning about.
      */
      const sent = await sendEmail({
        to: person.email,
        ...paymentProblemEmail({
          name: person.name,
          planName: input.planName,
          graceUntil: input.graceUntil,
        }),
      })

      if (!sent.success) {
        console.warn('[billing] payment problem email did not send', { to: person.email })
      }
    }
  } catch (error) {
    console.error('[billing] could not announce a payment problem', error)
  }
}

/** The subscriber stopped the renewal, or the provider did. */
export async function announceCancellation(input: {
  subjectType: 'user' | 'community'
  subject: string
  accessUntil: Date
}): Promise<void> {
  try {
    const people = await recipientsFor(input.subjectType, input.subject)
    const until = input.accessUntil.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    })

    for (const person of people) {
      await notify({
        user: person.id,
        type: 'SUBSCRIPTION_CANCELLED',
        category: 'system',
        title: 'Your plan will not renew',
        // Says what they keep, not only what they lose. Somebody who cancels
        // and then cannot tell whether they still have access will write in.
        message: `You will not be charged again. Everything stays available until ${until}.`,
        actionRoute: '/profile/settings',
        dedupeKey: `cancelled:${input.subject}:${input.accessUntil.toISOString()}`,
      })

      if (!person.email) continue

      /*
        A cancellation is a money decision and belongs in writing. Without
        this, the only record somebody had of stopping a recurring charge was
        an in-app row they would have to go looking for -- and the question it
        answers, "am I still being charged?", is one people ask their bank
        rather than the app.
      */
      const sent = await sendEmail({
        to: person.email,
        ...cancellationEmail({ name: person.name, accessUntil: input.accessUntil }),
      })

      if (!sent.success) {
        console.warn('[billing] cancellation email did not send', { to: person.email })
      }
    }
  } catch (error) {
    console.error('[billing] could not announce a cancellation', error)
  }
}

/**
 * A charge is coming, or access is about to end.
 *
 * Nothing warned anybody before this existed. The first a subscriber heard of
 * a renewal was the receipt, after the money had gone, or the failure notice
 * three days after it did not -- and the commonest reasons a card declines
 * here, an expired card or an empty account that morning, are all things the
 * subscriber could have fixed if anyone had told them it was coming.
 *
 * The same date means opposite things depending on standing, so the two are
 * never collapsed: on a live subscription it is a charge to expect, and on a
 * cancelled one it is the day everything stops. Calling the second a renewal
 * would be wrong in the direction that makes people angry.
 */
export async function announceRenewalDue(input: {
  subjectType: 'user' | 'community'
  subject: string
  planName: string
  amountMinor: number
  currency: CurrencyCode
  renewsOn: Date
  /** True when the plan is cancelling and this date is when access ends. */
  ending: boolean
}): Promise<void> {
  try {
    const people = await recipientsFor(input.subjectType, input.subject)
    const amount = formatMoney({ amountMinor: input.amountMinor, currency: input.currency })
    const on = input.renewsOn.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })

    for (const person of people) {
      await notify({
        user: person.id,
        type: input.ending ? 'SUBSCRIPTION_ENDING' : 'SUBSCRIPTION_RENEWING',
        category: 'system',
        /*
          Normal, not high. This is a courtesy before an expected event, not
          something gone wrong -- `announcePaymentProblem` is the high one,
          and making both loud would teach people to ignore the loud one.
        */
        title: input.ending ? 'Your plan ends soon' : 'Your plan renews soon',
        message: input.ending
          ? `You will not be charged again. Everything stays available until ${on}.`
          : `${input.planName} renews on ${on} for ${amount}.`,
        actionRoute: '/profile/settings',
        /*
          Keyed on the period this is about, so the sweep running every five
          minutes cannot say it twice -- and so next period's reminder is a
          different notice rather than a suppressed repeat of this one.
        */
        dedupeKey: `renewal-due:${input.subject}:${input.renewsOn.toISOString()}`,
      })

      if (!person.email) continue

      const sent = await sendEmail({
        to: person.email,
        ...renewalDueEmail({
          name: person.name,
          planName: input.planName,
          amountMinor: input.amountMinor,
          currency: input.currency,
          renewsOn: input.renewsOn,
          ending: input.ending,
        }),
      })

      if (!sent.success) {
        console.warn('[billing] renewal reminder email did not send', { to: person.email })
      }
    }
  } catch (error) {
    // A reminder that fails to send must never disturb the sweep that sends
    // it: expiry and grace run in the same pass and matter more than this.
    console.error('[billing] could not announce an upcoming renewal', error)
  }
}
