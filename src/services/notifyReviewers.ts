import User from '../models/User.js'
import {
  effectiveCapabilities,
  type AdminCapability,
  type AdminRole,
} from '../models/adminRole.js'
import { sendEmail } from './email.js'
import { emailLayout, escapeHtml } from './emailLayout.js'

/**
 * Telling the people who have to decide something that there is something to
 * decide.
 *
 * Both review queues were pull-only: an author submitted, the row appeared,
 * and it sat there until an administrator happened to open the screen. For a
 * queue nobody is watching that is not a delay, it is a stop -- the author has
 * no way to tell "being looked at" from "forgotten", and the only person who
 * could tell them does not know it is their turn.
 *
 * Two rules shape everything below, and they pull in opposite directions.
 *
 * It must never fail the thing it is reporting. An author's submission is
 * saved; whether an email left the building afterwards is our problem, not
 * theirs. So nothing here throws, nothing here is awaited by a request
 * handler, and a mail provider having a bad afternoon cannot turn a successful
 * submission into a 500.
 *
 * And it must never carry what the queue itself is careful not to show. The
 * identity queue exists to keep a government document away from the roles that
 * should not see it, behind a capability check, over a presigned link that is
 * minted once and recorded. An email announcing it carries none of that: it is
 * a copy of whatever it says, sitting unencrypted in an inbox, forwarded by
 * whoever likes. So the identity notice says that somebody is waiting and
 * where to go, and not one word about who they are or what they sent.
 */

/*
  One address for both queues when it is set, which is worth saying out loud:
  the identity notice then reaches whoever reads that mailbox, including
  people deliberately denied `authors.verify`. It carries nothing about the
  submission -- that is the whole design -- but it does disclose that one
  exists. An installation that minds should leave the variable blank and let
  the capability filter choose.
*/

/** Where the review screens live. The admin app if there is one, else the app. */
function adminBase(): string {
  const base =
    process.env.ADMIN_APP_URL || process.env.FRONTEND_URL || 'https://app.readhub.study'
  return base.replace(/\/$/, '')
}

/**
 * How much of a book title an email will carry.
 *
 * `title` has no `maxlength` on the schema and the body parser allows 100 KB,
 * so an author can name a book with a hundred kilobytes of text -- and every
 * administrator would receive that, once per submission. Truncated here
 * rather than constrained on the model, because tightening the schema would
 * start refusing saves of titles already in the database.
 */
const TITLE_LIMIT = 120

const shorten = (value: string): string =>
  value.length <= TITLE_LIMIT ? value : `${value.slice(0, TITLE_LIMIT)}…`

/**
 * Who should hear about this.
 *
 * A capability of `null` means every administrator, which is what book review
 * is: the decision is "is this the book it says it is, at a price we will put
 * our name to", and there is no reason to keep that from anyone trusted with
 * the panel. Identity passes `authors.verify`, which is what keeps `support`
 * out of a queue it cannot act on anyway.
 *
 * Resolved through `effectiveCapabilities` rather than by listing roles, so an
 * administrator whose account predates roles is included exactly as the
 * request-time check would include them. Two answers to the same question,
 * disagreeing, would mean mailing people who then get a 403 -- or worse, not
 * mailing the only person who could have decided it.
 */
async function reviewers(capability: AdminCapability | null): Promise<string[]> {
  /*
    A shared inbox wins outright when one is configured.

    Mailing every administrator individually is the right default -- it is the
    only one that works on the first day, before anybody has set anything up,
    and a queue notice that reaches nobody is the failure this exists to fix.
    But it scales badly and reads as noise the moment there are more than a
    few, so an installation that would rather have one address gets to say so
    without a code change.
  */
  const shared = (process.env.ADMIN_REVIEW_INBOX ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)
  /*
    Split on commas, because an operator given one variable called "inbox"
    will eventually put two addresses in it, and the unsplit version turns
    that into a single malformed recipient the provider rejects -- losing the
    notice for both queues and leaving nothing in the log but a count.
  */
  if (shared.length > 0) return shared

  const admins = await User.find({ role: 'admin' }).select('email adminRole').lean()

  return admins
    .filter((admin) => {
      if (!admin.email) return false
      if (!capability) return true
      return effectiveCapabilities(admin.adminRole as AdminRole | undefined).includes(capability)
    })
    .map((admin) => String(admin.email))
}

/**
 * Sends one notice, to everybody who should get it, and swallows everything.
 *
 * Addressed one at a time rather than as a single message with many
 * recipients: an administrator should not learn the email addresses of every
 * other administrator from a review notice, and a provider refusing one bad
 * address should not drop the notice for all the good ones.
 */
async function announce(
  capability: AdminCapability | null,
  subject: string,
  heading: string,
  bodyHtml: string,
  action: { label: string; url: string },
): Promise<void> {
  try {
    const to = await reviewers(capability)
    if (to.length === 0) {
      console.warn('[review] nobody to notify', { subject })
      return
    }

    const html = emailLayout({ heading, bodyHtml, action })

    /*
      One at a time, not a fan-out.

      Resend allows a couple of requests a second on the default account, so
      dispatching every administrator at once means the first two are
      notified and the rest come back 429 -- silently, since `sendEmail`
      swallows the error and returns a flag. A handful of sequential requests
      costs a moment in a call nobody is waiting on.
    */
    const missed: string[] = []
    for (const address of to) {
      const result = await sendEmail({ to: address, subject, html })
      if (!result.success) missed.push(address)
    }

    if (missed.length > 0) {
      /*
        The addresses, not a count. "failed: 2 of 4" tells you something is
        wrong and gives you no way to find out who was not told, which is the
        only fact that matters when the whole point is that somebody has to
        act.
      */
      console.error('[review] some review notices did not send', {
        subject,
        missed,
        of: to.length,
      })
    }
  } catch (error) {
    // Never the submitter's problem. Loud, because a silent queue is the thing
    // this was written to prevent and a broken notifier recreates it exactly.
    console.error('[review] could not send the review notice', error)
  }
}

/**
 * A book is waiting to be approved for sale.
 *
 * The title is included because a reviewer opening a queue of twelve wants to
 * know which one this is about, and a listing's title is destined to be public
 * the moment it is approved -- there is nothing here to protect. Escaped all
 * the same: it is text an author typed, and it is being put into HTML.
 */
export function notifyBookSubmitted(input: { title: string; penName?: string }): void {
  const by = input.penName ? ` by ${escapeHtml(input.penName)}` : ''

  void announce(
    null,
    'A book is waiting for review',
    'A book is waiting for review',
    `<p style="margin:0 0 12px">An author has submitted <strong>${escapeHtml(
      shorten(input.title),
    )}</strong>${by} for sale on ReadHub.</p>
     <p style="margin:0">Nothing goes on sale until somebody approves it, so the author is waiting on this.</p>`,
    { label: 'Open the review queue', url: `${adminBase()}/admin/books-review` },
  )
}

/**
 * Somebody has asked to be verified as an author.
 *
 * Deliberately contentless. No name, no document, no identity type, not even
 * the pen name -- an identity submission is the one thing in this system whose
 * existence is safe to mention and whose contents are not, and an email is a
 * copy that travels. Whoever opens the queue will see it there, behind the
 * capability check and the recorded presigned link, which is where seeing it
 * belongs.
 */
export function notifyKycSubmitted(): void {
  void announce(
    'authors.verify',
    'An author is waiting to be verified',
    'An author is waiting to be verified',
    `<p style="margin:0 0 12px">Somebody has sent in identity documents to publish on ReadHub.</p>
     <p style="margin:0">They cannot list anything until this is decided. The details are in the queue -- this email deliberately carries none of them.</p>`,
    { label: 'Open the verification queue', url: `${adminBase()}/admin/authors` },
  )
}
