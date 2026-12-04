import { formatMoney, type CurrencyCode } from '../../models/money.js'
import { BRAND, emailLayout, escapeHtml } from '../emailLayout.js'

/**
 * The billing emails, written as one set.
 *
 * These were not a set before. The receipt was hand-rolled HTML with no
 * masthead, no logo and no button, while every other email the service sends
 * -- verification, admin invites, reading reminders -- goes through
 * `emailLayout` and arrives branded. A reader who gets a branded email asking
 * them to confirm an address and an unbranded one telling them money left
 * their account has every reason to trust the second one less, which is
 * exactly backwards.
 *
 * So they share a layout, a detail table and a tone. The differences between
 * them are the ones that matter: what happened, what it cost, and what the
 * reader is expected to do about it.
 */

/** Where billing lives in the app. One place, so a route change moves them all. */
function billingUrl(): string {
  const base = (process.env.FRONTEND_URL ?? 'https://app.readhub.study').replace(/\/$/, '')
  return `${base}/profile/settings`
}

const longDate = (value: Date): string =>
  value.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })

/** The short date the grace notice uses, where the year is never in doubt. */
const shortDate = (value: Date): string =>
  value.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })

/**
 * A greeting that cannot carry markup into the message.
 *
 * The name is a username, which the reader chose, and the old receipt
 * interpolated it into HTML unescaped. Only ever into their own email, so
 * nobody else was reachable through it -- but an email that renders somebody's
 * username as markup is still a bug, and escaping it costs nothing.
 */
const greeting = (name?: string): string => (name ? `Hi ${escapeHtml(name)},` : 'Hi,')

const paragraph = (html: string): string =>
  `<p style="margin:0 0 16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.65;color:${BRAND.inkSoft}">${html}</p>`

/**
 * The figures, as a table rather than a sentence.
 *
 * What somebody looks for weeks later is the amount and the date, and both
 * are easier to find set out than buried in prose. Values are escaped because
 * a plan name is set by an admin and passes through here untouched otherwise.
 */
function detailRows(rows: { label: string; value: string }[]): string {
  const cells = rows
    .map(
      ({ label, value }) => `
        <tr>
          <td style="padding:9px 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:${BRAND.inkFaint}">${escapeHtml(label)}</td>
          <td style="padding:9px 0;font-family:Arial,Helvetica,sans-serif;font-size:14px;text-align:right;font-weight:bold;color:${BRAND.ink}">${escapeHtml(value)}</td>
        </tr>`,
    )
    .join('')

  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
           style="border-top:1px solid ${BRAND.line};border-bottom:1px solid ${BRAND.line};margin:4px 0 20px">
      ${cells}
    </table>`
}

export interface ReceiptEmail {
  name?: string
  planName: string
  amountMinor: number
  currency: CurrencyCode
  renewsOn: Date
  kind: 'initial' | 'renewal'
}

/** Money arrived and access is granted. The thing people go looking for later. */
export function receiptEmail(input: ReceiptEmail): { subject: string; html: string } {
  const amount = formatMoney({ amountMinor: input.amountMinor, currency: input.currency })
  const renews = longDate(input.renewsOn)
  const renewal = input.kind === 'renewal'

  return {
    subject: renewal ? `Your ReadHub plan renewed — ${amount}` : `Your ReadHub receipt — ${amount}`,
    html: emailLayout({
      heading: renewal ? 'Your plan renewed' : 'Your payment went through',
      bodyHtml: [
        paragraph(
          `${greeting(input.name)} ${
            renewal
              ? 'your ReadHub plan has renewed for another period.'
              : 'your ReadHub plan is active, and everything it includes is available now.'
          }`,
        ),
        detailRows([
          { label: 'Plan', value: input.planName },
          { label: 'Amount', value: amount },
          { label: 'Renews on', value: renews },
        ]),
      ].join(''),
      action: { url: billingUrl(), label: 'See your plan' },
      footnote: `You can cancel any time from your billing settings. Cancelling stops the next charge and you keep everything until ${renews}.`,
    }),
  }
}

export interface RenewalDueEmail {
  name?: string
  planName: string
  amountMinor: number
  currency: CurrencyCode
  renewsOn: Date
  /** True when the plan was cancelled and this date is when access ends. */
  ending: boolean
}

/**
 * A charge is coming, or access is about to end.
 *
 * There was no warning of any kind before this. The first a subscriber heard
 * about a renewal was either the receipt, after the money had gone, or the
 * failure notice three days later -- and for the commonest reasons a Nigerian
 * card declines, an expired card or an empty account that morning, being told
 * beforehand is the difference between a renewal and a lapse.
 *
 * Two shapes, because the same date means opposite things. On a live
 * subscription it is a charge to expect. On a cancelled one it is the day
 * everything stops, and calling that a renewal would be wrong in the one
 * direction that makes people angry.
 */
export function renewalDueEmail(input: RenewalDueEmail): { subject: string; html: string } {
  const amount = formatMoney({ amountMinor: input.amountMinor, currency: input.currency })
  const on = longDate(input.renewsOn)

  if (input.ending) {
    return {
      subject: `Your ReadHub plan ends on ${on}`,
      html: emailLayout({
        heading: 'Your plan ends soon',
        bodyHtml: [
          paragraph(
            `${greeting(input.name)} you cancelled your ReadHub plan, so it will not renew. Everything stays exactly as it is until ${escapeHtml(on)}.`,
          ),
          detailRows([
            { label: 'Plan', value: input.planName },
            { label: 'Access until', value: on },
          ]),
          paragraph(
            'Nothing you have made will be deleted. If you change your mind, starting again picks up where you left off.',
          ),
        ].join(''),
        action: { url: billingUrl(), label: 'Keep my plan' },
        footnote: 'You will not be charged again unless you choose to subscribe.',
      }),
    }
  }

  return {
    subject: `Your ReadHub plan renews on ${on} — ${amount}`,
    html: emailLayout({
      heading: 'Your plan renews soon',
      bodyHtml: [
        paragraph(
          `${greeting(input.name)} this is just so it is not a surprise: your ReadHub plan renews automatically on ${escapeHtml(on)}, and the card you paid with will be charged.`,
        ),
        detailRows([
          { label: 'Plan', value: input.planName },
          { label: 'Amount', value: amount },
          { label: 'Renews on', value: on },
        ]),
        paragraph(
          'If that card has expired or you would rather not continue, you have until then to change it or cancel.',
        ),
      ].join(''),
      action: { url: billingUrl(), label: 'Manage your plan' },
      footnote: 'Cancelling stops the next charge. You keep everything until the date above.',
    }),
  }
}

export interface PaymentProblemEmail {
  name?: string
  planName?: string
  graceUntil?: Date
}

/**
 * The renewal did not go through.
 *
 * Leads with what they keep, not with what failed. Somebody reading this has
 * done nothing wrong -- a card expired -- and the useful content is the
 * deadline and the one action that fixes it.
 */
export function paymentProblemEmail(input: PaymentProblemEmail): {
  subject: string
  html: string
} {
  const until = input.graceUntil ? shortDate(input.graceUntil) : null

  return {
    subject: 'We could not take your ReadHub payment',
    html: emailLayout({
      heading: 'We could not take your payment',
      bodyHtml: [
        paragraph(
          `${greeting(input.name)} your ReadHub plan did not renew${
            input.planName ? ` (${escapeHtml(input.planName)})` : ''
          }. This is almost always an expired card or a bank declining the charge, and it takes a minute to put right.`,
        ),
        until
          ? paragraph(
              `<strong style="color:${BRAND.ink}">You keep everything until ${escapeHtml(until)}.</strong> Updating your card before then means nothing changes at all.`,
            )
          : paragraph('Updating your card will start the plan again straight away.'),
      ].join(''),
      action: { url: billingUrl(), label: 'Update your card' },
      footnote:
        'If you meant to stop paying, you can ignore this. Nothing you have made will be deleted either way.',
    }),
  }
}

export interface CancellationEmail {
  name?: string
  accessUntil: Date
}

/** Confirmation that a cancellation was received. Says what they keep. */
export function cancellationEmail(input: CancellationEmail): { subject: string; html: string } {
  const until = longDate(input.accessUntil)

  return {
    subject: 'Your ReadHub plan will not renew',
    html: emailLayout({
      heading: 'Your plan will not renew',
      bodyHtml: [
        paragraph(
          `${greeting(input.name)} that is done — you will not be charged again.`,
        ),
        detailRows([{ label: 'Everything stays available until', value: until }]),
        paragraph(
          'Nothing you have made will be deleted when it ends. Your notes, groups and reading history stay where they are.',
        ),
      ].join(''),
      action: { url: billingUrl(), label: 'See your plan' },
      footnote: 'Changed your mind? Subscribing again before that date keeps it unbroken.',
    }),
  }
}
