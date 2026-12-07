import type { Request } from 'express'
import { Types } from 'mongoose'

import AuditLog, {
  AUDIT_TTL_DAYS,
  type AuditCategory,
  type AuditOutcome,
} from '../models/auditLog.js'
import User from '../models/User.js'

/**
 * Writing down who did what.
 *
 * Three rules, and the first outranks the other two.
 *
 * Recording must never break the thing being recorded. Every write here is
 * wrapped: if the audit insert fails, the member is still removed and the plan
 * is still archived, and the failure goes to the server log. An audit trail
 * that can take the application down with it gets switched off within a week,
 * and then there is no audit trail at all.
 *
 * It is awaited rather than fired and forgotten. One small insert costs
 * little, and the alternative loses exactly the entries worth having -- the
 * ones written moments before a process dies.
 *
 * Nothing sensitive goes in. `metadata` is for the handful of details that
 * make an entry mean something, and `redact` below strips anything that looks
 * like a credential on the way in. A request body is never passed in whole.
 */

/** Keys whose values never belong in a log, whatever they are nested inside. */
const SECRET_KEYS =
  /*
    `account`, `iban`, `nuban` and `bank` were added when bank details arrived.
    The withdrawal entry already avoided the account number by remembering to
    -- this is the guard doing it instead, so the next caller does not have
    to. The realistic way one gets in is free text: an administrator pasting
    "wrong account, should be 0123456789" into a rejection note, which lands
    in a never-expiring money row that anybody with `audit.read` can read.
  */
  /pass(word|phrase)?|token|secret|authorization|cookie|otp|pin|cvv|card|^key$|apikey|hash|signature|account(number|no)?|iban|nuban|bank(account)?/i

/** Values longer than this are truncated: metadata is a note, not a payload. */
const MAX_VALUE = 300
const MAX_KEYS = 24

/**
 * Strips credentials and trims bulk out of a metadata object.
 *
 * Shallow by design, one level deep. Anything that needs more nesting than
 * that is a payload, and payloads belong in the application log where they
 * expire, not in a record kept for years.
 */
function redact(input?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined

  const out: Record<string, unknown> = {}
  let count = 0

  for (const [key, value] of Object.entries(input)) {
    if (count >= MAX_KEYS) break
    count += 1

    if (SECRET_KEYS.test(key)) {
      out[key] = '[redacted]'
      continue
    }

    if (value === null || value === undefined) {
      out[key] = value
      continue
    }

    if (typeof value === 'string') {
      out[key] = value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}…` : value
      continue
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
      continue
    }

    if (value instanceof Date) {
      out[key] = value.toISOString()
      continue
    }

    // Objects and arrays are summarised rather than stored. Keeping the shape
    // without the contents is enough to know what happened.
    try {
      const text = JSON.stringify(value)
      out[key] = text && text.length <= MAX_VALUE ? JSON.parse(text) : `[${typeof value}]`
    } catch {
      out[key] = '[unserialisable]'
    }
  }

  return out
}

/**
 * The caller's address, as far as it can be trusted.
 *
 * `req.ip` already honours the `trust proxy` setting, which is pinned to one
 * hop because exactly one proxy sits in front of this. Reading
 * `x-forwarded-for` directly here would take whatever the client claimed.
 */
function addressOf(req: Request): string | undefined {
  const ip = req.ip ?? req.socket?.remoteAddress ?? undefined
  if (!ip) return undefined
  // ::ffff:1.2.3.4 is an IPv4 address wearing an IPv6 coat.
  return ip.replace(/^::ffff:/, '').slice(0, 64)
}

function expiryFor(category: AuditCategory): Date | undefined {
  const days = AUDIT_TTL_DAYS[category]
  if (!days) return undefined
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000)
}

export interface AuditInput {
  category: AuditCategory
  /** Dotted: `plan.archived`, `member.removed`, `auth.login.failed`. */
  action: string
  outcome?: AuditOutcome
  target?: { type?: string; id?: unknown; label?: string }
  metadata?: Record<string, unknown>
  /** Saves a lookup when the caller already has the actor loaded. */
  actorName?: string
  actorRole?: string
}

/**
 * Records an action taken by whoever made this request.
 *
 * The actor's display name is resolved once and snapshotted. Resolving it at
 * read time instead would mean an entry about a deleted account showing a
 * blank where the name should be -- which is the one entry somebody is most
 * likely to be looking for.
 */
export async function audit(
  req: Request,
  input: AuditInput,
  options?: {
    /*
      Rethrow instead of swallowing.

      The default is to swallow, and for almost everything that is right: the
      action already happened, and failing the response because the note about
      it could not be filed would be worse than the missing note.

      A handful of actions invert that. Opening somebody's identity document
      is one: there, the audit entry is not a note about something that
      already happened, it is the precondition for letting it happen at all.
      An unaccountable look at a passport is worse than a reviewer being told
      to try again, so that caller asks for the failure.
    */
    strict?: boolean
  },
): Promise<void> {
  try {
    const actorId = req.user?.id

    let actorName = input.actorName
    let actorRole = input.actorRole

    if (actorId && (!actorName || !actorRole)) {
      const user = await User.findById(actorId).select('username email role').lean()
      actorName = actorName ?? user?.username ?? user?.email ?? 'Unknown account'
      actorRole = actorRole ?? user?.role
    }

    await AuditLog.create({
      actor: actorId && Types.ObjectId.isValid(actorId) ? new Types.ObjectId(actorId) : undefined,
      actorName: actorName ?? 'Anonymous',
      actorRole,
      category: input.category,
      action: input.action,
      outcome: input.outcome ?? 'success',
      targetType: input.target?.type,
      targetId: input.target?.id ? String(input.target.id).slice(0, 80) : undefined,
      targetLabel: input.target?.label?.slice(0, 200),
      metadata: redact(input.metadata),
      ip: addressOf(req),
      userAgent: req.header('user-agent')?.slice(0, 300),
      expiresAt: expiryFor(input.category),
    })
  } catch (error) {
    console.error('[audit] could not record an entry', { action: input.action, error })
    // Only where the caller has said the entry gates the action.
    if (options?.strict) throw error
  }
}

/**
 * Records something the system did on its own.
 *
 * A reconciliation sweep, a webhook, a subscription lapsing. There is no
 * request and no person, so there is no address to record either -- and the
 * actor reads as the system rather than as a blank.
 */
export async function auditSystem(input: AuditInput & { actorName?: string }): Promise<void> {
  try {
    await AuditLog.create({
      actorName: input.actorName ?? 'System',
      actorRole: 'system',
      category: input.category,
      action: input.action,
      outcome: input.outcome ?? 'success',
      targetType: input.target?.type,
      targetId: input.target?.id ? String(input.target.id).slice(0, 80) : undefined,
      targetLabel: input.target?.label?.slice(0, 200),
      metadata: redact(input.metadata),
      expiresAt: expiryFor(input.category),
    })
  } catch (error) {
    console.error('[audit] could not record a system entry', { action: input.action, error })
  }
}

/**
 * Records an attempt by somebody we could not identify.
 *
 * Failed sign-ins are the point of this one: there is no `req.user`, and the
 * email tried is the only handle on who it was meant to be. Kept deliberately
 * -- a run of failures against one address from one IP is the clearest signal
 * of an attack this system has.
 */
export async function auditAnonymous(
  req: Request,
  input: AuditInput & { attemptedIdentity?: string },
): Promise<void> {
  try {
    await AuditLog.create({
      actorName: input.attemptedIdentity
        ? `Attempted: ${input.attemptedIdentity.slice(0, 100)}`
        : 'Anonymous',
      category: input.category,
      action: input.action,
      outcome: input.outcome ?? 'failure',
      targetType: input.target?.type,
      targetId: input.target?.id ? String(input.target.id).slice(0, 80) : undefined,
      targetLabel: input.target?.label?.slice(0, 200),
      metadata: redact(input.metadata),
      ip: addressOf(req),
      userAgent: req.header('user-agent')?.slice(0, 300),
      expiresAt: expiryFor(input.category),
    })
  } catch (error) {
    console.error('[audit] could not record an anonymous entry', { action: input.action, error })
  }
}

/**
 * The catalogue, so the admin screen's filter is not a free-text box.
 *
 * Declared here rather than derived from the rows: a filter built from what
 * happens to be in the collection cannot offer an action that has not occurred
 * yet, which is precisely the one somebody is checking for.
 */
export const AUDIT_ACTIONS: { action: string; category: AuditCategory; label: string }[] = [
  // Privileged
  /*
    Payouts, in the catalogue because the audit screen builds its filter from
    this array. An action missing from it is one nobody can search for --
    which, as the note on the array says, is precisely the one somebody will
    be looking for.
  */
  { action: 'withdrawal.requested', category: 'money', label: 'Withdrawal requested' },
  { action: 'withdrawal.cancelled', category: 'money', label: 'Withdrawal cancelled' },
  { action: 'withdrawal.approved', category: 'money', label: 'Withdrawal approved' },
  { action: 'withdrawal.paid', category: 'money', label: 'Withdrawal paid' },
  { action: 'withdrawal.rejected', category: 'money', label: 'Withdrawal rejected' },
  { action: 'withdrawal.failed', category: 'money', label: 'Withdrawal failed' },
  { action: 'withdrawal.mandate.viewed', category: 'privileged', label: 'Bank mandate viewed' },
  { action: 'plan.created', category: 'privileged', label: 'Plan created' },
  { action: 'plan.updated', category: 'privileged', label: 'Plan updated' },
  { action: 'plan.archived', category: 'privileged', label: 'Plan archived' },
  { action: 'plan.setup.retried', category: 'privileged', label: 'Plan setup retried' },
  { action: 'feature.gated', category: 'privileged', label: 'Feature gated' },
  { action: 'feature.freed', category: 'privileged', label: 'Feature freed' },
  { action: 'admin.invited', category: 'privileged', label: 'Admin invited' },
  { action: 'admin.invite.accepted', category: 'privileged', label: 'Admin invite accepted' },
  { action: 'report.decided', category: 'privileged', label: 'Report decided' },
  { action: 'buddy.profile.hidden', category: 'privileged', label: 'Buddy profile hidden' },
  { action: 'member.role.changed', category: 'privileged', label: 'Member role changed' },
  { action: 'member.removed', category: 'privileged', label: 'Member removed' },
  { action: 'community.deleted', category: 'privileged', label: 'Community deleted' },
  /*
    `privileged`, not `activity`, and the difference is the TTL.

    Deleting a reading group ends the conversation and the schedule that went
    with it, and the question it raises -- "the group we were reading in is
    gone, who did that?" -- is asked long after an activity row would have
    expired.

    `group.created` sits here for the same reason rather than among the
    activity rows below. The group slot it spends is held for as long as the
    group exists, so "who used these up" is asked well outside a ninety-day
    window -- and an answer that expires while the condition it explains is
    still in force is not an answer. The sociable half of the event is in the
    community feed; this is the half somebody audits.
  */
  { action: 'group.deleted', category: 'privileged', label: 'Reading group deleted' },
  { action: 'group.created', category: 'privileged', label: 'Reading group created' },
  { action: 'community.rules.updated', category: 'privileged', label: 'Community rules updated' },
  { action: 'author.kyc.submitted', category: 'privileged', label: 'Author identity submitted' },
  { action: 'author.kyc.approved', category: 'privileged', label: 'Author identity approved' },
  { action: 'author.kyc.rejected', category: 'privileged', label: 'Author identity rejected' },
  /*
    Looking at the document is its own event, not a detail of the decision.
    A reviewer may open an identity document and decide nothing, and that is
    exactly the access worth accounting for afterwards.

    `privileged`, not `security`, and the difference is a TTL: security
    entries are deleted after 180 days. "Which administrator opened this
    person's ID" is precisely what a subject-access request or a breach
    investigation needs years later -- it must not expire on the same horizon
    as the document it describes.
  */
  { action: 'author.kyc.document.viewed', category: 'privileged', label: 'Identity document opened' },
  { action: 'author.kyc.document.purged', category: 'privileged', label: 'Identity document purged' },
  /*
    Deciding a listing is privileged, not money.

    No money moves when a book is approved; what changes is whether it may
    move later. The entry has to say which book, at what price, and on whose
    judgement, because the first question after a disputed sale is whether
    anybody checked the thing before it went on sale.
  */
  { action: 'book.listing.approved', category: 'privileged', label: 'Book listing approved' },
  { action: 'book.listing.rejected', category: 'privileged', label: 'Book listing rejected' },
  { action: 'book.listing.delisted', category: 'privileged', label: 'Book listing taken off sale' },

  // Money
  { action: 'checkout.started', category: 'money', label: 'Checkout started' },
  { action: 'payment.granted', category: 'money', label: 'Payment granted' },
  { action: 'payment.refused', category: 'money', label: 'Payment refused' },
  { action: 'subscription.cancelled', category: 'money', label: 'Subscription cancelled' },
  { action: 'subscription.lapsed', category: 'money', label: 'Subscription lapsed' },
  { action: 'reconciliation.run', category: 'money', label: 'Reconciliation run' },
  { action: 'payments.paused', category: 'money', label: 'Payments paused' },
  { action: 'payments.resumed', category: 'money', label: 'Payments resumed' },
  /*
    Money, because it changes what every author is paid from the next sale on.
    Sales already made keep the rate they froze, so this entry is the only
    record of when the terms changed -- which is what an author asking "why is
    my cut different this month?" is owed an answer from.
  */
  { action: 'commission.rate.changed', category: 'money', label: 'Commission rate changed' },

  // Security
  { action: 'auth.login', category: 'security', label: 'Signed in' },
  { action: 'auth.login.failed', category: 'security', label: 'Sign-in failed' },
  { action: 'auth.logout', category: 'security', label: 'Signed out' },
  { action: 'auth.register', category: 'security', label: 'Account created' },
  { action: 'auth.password.reset.requested', category: 'security', label: 'Password reset asked' },
  { action: 'auth.password.reset.completed', category: 'security', label: 'Password reset done' },

  // Activity
  { action: 'book.added', category: 'activity', label: 'Book added' },
  // The author's own side of the queue: what they asked for, and at what price.
  { action: 'book.listing.submitted', category: 'activity', label: 'Book listing submitted' },
  { action: 'book.listing.withdrawn', category: 'activity', label: 'Book listing withdrawn by author' },
  { action: 'book.completed', category: 'activity', label: 'Book completed' },
  { action: 'community.joined', category: 'activity', label: 'Community joined' },
  { action: 'buddy.accepted', category: 'activity', label: 'Buddy accepted' },
]
