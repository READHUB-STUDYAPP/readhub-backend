import { formatMoney, type CurrencyCode } from '../../models/money.js'
import CommunityMember from '../../models/communityMember.js'
import User from '../../models/User.js'
import { sendEmail } from '../email.js'
import { notify } from '../notification.service.js'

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

function receiptHtml(input: {
  name?: string
  planName: string
  amountMinor: number
  currency: CurrencyCode
  renewsOn: Date
  kind: 'initial' | 'renewal'
}): string {
  const amount = formatMoney({ amountMinor: input.amountMinor, currency: input.currency })
  const renews = input.renewsOn.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })

  return `
    <div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;max-width:520px;margin:0 auto;color:#0d1726">
      <h2 style="font-size:20px;margin:0 0 16px">
        ${input.kind === 'renewal' ? 'Your plan renewed' : 'Thanks — your payment went through'}
      </h2>
      <p style="font-size:15px;line-height:1.6;color:#475569;margin:0 0 20px">
        ${input.name ? `Hi ${input.name},` : 'Hi,'}
        ${
          input.kind === 'renewal'
            ? 'your ReadHub plan has renewed for another period.'
            : 'your ReadHub plan is active and everything it includes is available now.'
        }
      </p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:20px">
        <tr><td style="padding:8px 0;color:#64748b">Plan</td><td style="padding:8px 0;text-align:right;font-weight:600">${input.planName}</td></tr>
        <tr><td style="padding:8px 0;color:#64748b">Amount</td><td style="padding:8px 0;text-align:right;font-weight:600">${amount}</td></tr>
        <tr><td style="padding:8px 0;color:#64748b">Renews on</td><td style="padding:8px 0;text-align:right;font-weight:600">${renews}</td></tr>
      </table>
      <p style="font-size:13px;line-height:1.6;color:#64748b;margin:0">
        You can cancel any time from your billing settings. Cancelling stops the
        next charge and you keep everything until ${renews}.
      </p>
    </div>
  `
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
        subject:
          input.kind === 'renewal'
            ? `Your ReadHub plan renewed — ${amount}`
            : `Your ReadHub receipt — ${amount}`,
        html: receiptHtml({ ...input, name: person.name }),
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
    }
  } catch (error) {
    console.error('[billing] could not announce a cancellation', error)
  }
}
