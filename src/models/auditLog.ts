import mongoose, { Schema, Document, Model, Types } from 'mongoose'

/**
 * Who did what, to what, and from where.
 *
 * Distinct from the two logs that already exist, and the distinction is the
 * point. `PaymentEvent` records what Flutterwave *told us*; `CommunityActivity`
 * is a social feed readers see. Neither answers "which administrator archived
 * that plan", "who removed this member", or "where was that sign-in attempt
 * coming from" -- and those are the questions asked precisely when something
 * has gone wrong and nobody can remember.
 *
 * Append-only by construction. There is no update path and no delete endpoint:
 * a log an administrator can quietly edit is worth nothing for the one case it
 * exists to cover, which is an administrator doing something they should not.
 * Rows leave only by expiring, and only in the categories that are allowed to.
 *
 * The actor's name and role are snapshotted beside the reference. An entry
 * saying "removed by a user who no longer exists" is useless; one saying
 * "removed by Amara O., then an owner" still reads correctly years later, even
 * after the account is gone or the role has changed.
 */

/**
 * What kind of record this is, which decides how long it is kept.
 *
 * `privileged` and `money` are low-volume and are the ones somebody will want
 * in two years, so they never expire. `security` and `activity` are frequent
 * and lose their value quickly, so they carry a TTL -- the same arrangement
 * CommunityActivity already uses, for the same reason.
 */
export type AuditCategory = 'privileged' | 'money' | 'security' | 'activity'

/** How long the expiring categories are kept. */
export const AUDIT_TTL_DAYS: Partial<Record<AuditCategory, number>> = {
  security: 180,
  activity: 90,
}

export type AuditOutcome = 'success' | 'failure'

export interface IAuditLog extends Document {
  /** Absent when the system acted on its own -- a sweep, a webhook. */
  actor?: Types.ObjectId
  /** Snapshot, so the entry survives the account being renamed or deleted. */
  actorName: string
  /** The role held *at the time*, which is not always the role held now. */
  actorRole?: string
  category: AuditCategory
  /**
   * A dotted name: `plan.archived`, `member.removed`, `auth.login.failed`.
   *
   * Dotted rather than free text so the admin screen can group and filter by
   * prefix without a lookup table that drifts from the code using it.
   */
  action: string
  outcome: AuditOutcome
  /** What it was done to. `label` is snapshotted for the same reason as the name. */
  targetType?: string
  targetId?: string
  targetLabel?: string
  /**
   * The few details that make the entry mean something -- an old and new value,
   * a reason, an amount. Deliberately small, and never a request body: see
   * `redact` in services/audit.ts for what is stripped on the way in.
   */
  metadata?: Record<string, unknown>
  /**
   * Where it came from.
   *
   * The difference between "an administrator archived the plan" and "an
   * administrator archived the plan from an address nobody recognises". Kept
   * because it is the first thing anyone asks after a suspected compromise,
   * and it expires with the row in the categories that expire.
   */
  ip?: string
  userAgent?: string
  createdAt: Date
  /** Set only for the categories that expire. Absent means kept. */
  expiresAt?: Date
}

const auditLogSchema = new Schema<IAuditLog>(
  {
    actor: { type: Schema.Types.ObjectId, ref: 'User' },
    actorName: { type: String, required: true, maxlength: 120 },
    actorRole: { type: String, maxlength: 40 },
    category: {
      type: String,
      required: true,
      enum: ['privileged', 'money', 'security', 'activity'],
    },
    action: { type: String, required: true, maxlength: 80, trim: true },
    outcome: { type: String, required: true, enum: ['success', 'failure'], default: 'success' },
    targetType: { type: String, maxlength: 40 },
    targetId: { type: String, maxlength: 80 },
    targetLabel: { type: String, maxlength: 200 },
    metadata: { type: Schema.Types.Mixed },
    ip: { type: String, maxlength: 64 },
    userAgent: { type: String, maxlength: 300 },
    expiresAt: { type: Date },
  },
  {
    // Only createdAt. There is no updatedAt because there is no update: an
    // entry that can be modified is not a record of anything.
    timestamps: { createdAt: true, updatedAt: false },
  },
)

/*
  The TTL.

  Partial on `expiresAt` existing, so the rows that are meant to be kept are
  not merely kept by having a null date -- they are outside the index
  altogether, and no future change to the TTL can reach them.
*/
auditLogSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0, partialFilterExpression: { expiresAt: { $type: 'date' } } },
)

// The default view: everything, newest first.
auditLogSchema.index({ createdAt: -1 })

// "What has this person done?" -- the question asked about one account.
auditLogSchema.index({ actor: 1, createdAt: -1 })

// The admin screen's filters.
auditLogSchema.index({ category: 1, createdAt: -1 })
auditLogSchema.index({ action: 1, createdAt: -1 })

// "What happened to this plan / this community / this member?"
auditLogSchema.index({ targetType: 1, targetId: 1, createdAt: -1 })

const AuditLog: Model<IAuditLog> = mongoose.model<IAuditLog>('AuditLog', auditLogSchema)

export default AuditLog
