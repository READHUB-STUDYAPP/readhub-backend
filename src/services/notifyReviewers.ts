import User from '../models/User.js'
import {
  effectiveCapabilities,
  type AdminCapability,
  type AdminRole,
} from '../models/adminRole.js'
import { sendEmail } from './email.js'
import { emailLayout } from './emailLayout.js'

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

/** Where the review screens live. The admin app if there is one, else the app. */
function adminBase(): string {
  const base =
    process.env.ADMIN_APP_URL || process.env.FRONTEND_URL || 'https://app.readhub.study'
  return base.replace(/\/$/, '')
}

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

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
  const shared = process.env.ADMIN_REVIEW_INBOX?.trim()
  if (shared) return [shared]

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
    const results = await Promise.all(to.map((address) => sendEmail({ to: address, subject, html })))

    const failed = results.filter((result) => !result.success).length
    if (failed) {
      console.error('[review] some review notices did not send', {
        subject,
        failed,
        of: results.length,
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
      input.title,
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
