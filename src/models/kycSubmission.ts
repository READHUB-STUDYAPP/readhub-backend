import mongoose, { Schema, Document, Model, Types } from 'mongoose'

/**
 * What an author submitted to prove they are who they say they are.
 *
 * Kept apart from `AuthorProfile` on purpose. The profile is public-facing —
 * pen name, bio, photograph — and is read on every author page. This holds a
 * government identity document, and the two should never be one query away
 * from each other: a careless `.populate()` on a public endpoint is all it
 * would take.
 *
 * A submission is never edited and never deleted. A rejected author
 * resubmits, which creates a new row, so the history of what was shown and
 * who decided what survives — that history is the only thing that can answer
 * "why was this person approved?" a year later.
 *
 * The document itself lives in the private bucket. What is stored here is its
 * key, never a URL: a URL implies something that can be opened, and nothing
 * about this can be opened without an administrator's presigned request being
 * minted and recorded.
 */

export type KycStatus = 'pending' | 'approved' | 'rejected'

/** What an author may offer as identity. Narrow on purpose. */
export const KYC_ID_TYPES = ['nin', 'passport', 'drivers_licence', 'voters_card'] as const
export type KycIdType = (typeof KYC_ID_TYPES)[number]

export const KYC_ID_TYPE_LABELS: Record<KycIdType, string> = {
  nin: 'National ID (NIN)',
  passport: 'International passport',
  drivers_licence: "Driver's licence",
  voters_card: "Voter's card",
}

/**
 * How long a document is kept after a decision.
 *
 * Long enough to answer a dispute about the decision, short enough that we
 * are not sitting on a pile of identity documents forever. The row survives;
 * only the file is removed, so the audit trail of who decided what is intact
 * and unreadable at the same time.
 */
export const KYC_DOCUMENT_RETENTION_DAYS = 180

export interface IKycSubmission extends Document {
  author: Types.ObjectId
  user: Types.ObjectId

  idType: KycIdType
  /** Object key in the PRIVATE bucket. Never a URL, never public. */
  documentKey?: string
  /** Removed by the retention sweep once this passes. */
  documentPurgeAfter?: Date
  documentPurgedAt?: Date

  /** Where their work can already be found. Optional; some authors are new. */
  publishedWorkUrl?: string
  /** The name on the document, for the reviewer to compare against. */
  legalName: string

  status: KycStatus
  reviewedBy?: Types.ObjectId
  reviewedAt?: Date
  /** Required on rejection: an author cannot fix what they are not told. */
  rejectionReason?: string

  createdAt: Date
  updatedAt: Date
}

const kycSubmissionSchema = new Schema<IKycSubmission>(
  {
    author: { type: Schema.Types.ObjectId, ref: 'AuthorProfile', required: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    idType: { type: String, required: true, enum: KYC_ID_TYPES as unknown as string[] },
    documentKey: { type: String },
    documentPurgeAfter: { type: Date },
    documentPurgedAt: { type: Date },

    publishedWorkUrl: { type: String, trim: true, maxlength: 500 },
    legalName: { type: String, required: true, trim: true, maxlength: 160 },

    status: { type: String, required: true, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    rejectionReason: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true },
)

/*
  The review queue: oldest first, because somebody has been waiting.

  Partial on `pending` so the index stays small as approved submissions
  accumulate — the queue is the only thing read at volume.
*/
kycSubmissionSchema.index(
  { status: 1, createdAt: 1 },
  { partialFilterExpression: { status: 'pending' } },
)

/*
  One pending submission per author.

  Without this, an author tapping Submit twice files two rows and two
  reviewers can each approve one, which is how the same person ends up
  approved on the strength of a document nobody looked at.
*/
kycSubmissionSchema.index(
  { author: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' } },
)

/** The retention sweep's query: decided, still holding a file, past its date. */
kycSubmissionSchema.index(
  { documentPurgeAfter: 1 },
  { partialFilterExpression: { documentKey: { $exists: true } } },
)

const KycSubmission: Model<IKycSubmission> = mongoose.model<IKycSubmission>(
  'KycSubmission',
  kycSubmissionSchema,
)

export default KycSubmission
