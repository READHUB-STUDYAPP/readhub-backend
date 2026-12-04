import type { Request, Response } from 'express'
import { Types } from 'mongoose'

import AuthorProfile from '../models/authorProfile.js'
import KycSubmission, {
  KYC_DOCUMENT_RETENTION_DAYS,
  KYC_ID_TYPES,
  type KycIdType,
  type KycStatus,
} from '../models/kycSubmission.js'
import User from '../models/User.js'
import {
  buildKey,
  presignPrivatePut,
  presignPrivateGet,
  privateObjectExists,
} from '../config/s3.js'
import KycUpload, { KYC_UPLOAD_GRACE_HOURS } from '../models/kycUpload.js'
import { audit } from '../services/audit.js'
import { notifyKycSubmitted } from '../services/notifyReviewers.js'
import { notify } from '../services/notification.service.js'

/**
 * Proving an author is who they say they are.
 *
 * The flow this replaces simply flipped a profile to `pending` and gave the
 * reviewer a pen name and a biography to decide on — which is not a decision,
 * it is a guess. An author now sends a legal name and a government ID, and an
 * administrator looks at both before anybody can list a book for sale.
 *
 * Three rules shape everything here, and all three exist because the thing
 * being handled is somebody's identity document:
 *
 *   The file never touches this server. The browser uploads straight to a
 *   private bucket with a short-lived presigned PUT, so the document is not in
 *   our logs, our memory or our temp directory.
 *
 *   Nothing stores a URL. The row holds an object key. A URL is a thing that
 *   can be opened; a key is a thing that needs an administrator and an audit
 *   entry before it becomes openable.
 *
 *   Looking is an event. Opening a document is audited separately from
 *   deciding on it, because a reviewer may look and decide nothing, and that
 *   is exactly the access worth being able to account for later.
 */

/**
 * One shape for a failure, and never the error's own words.
 *
 * A non-ObjectId in the path makes Mongoose throw a CastError, and echoing
 * `error.message` back hands a caller the internals of a collection holding
 * identity documents.
 */
function serverError(res: Response, where: string, error: unknown) {
  console.error(`[kyc] ${where}`, error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

const param = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** Images and PDFs only, and only what a phone camera or scanner produces. */
const ALLOWED_DOCUMENT_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'application/pdf',
])

const EXTENSION_FOR: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
}

/* ------------------------------------------------------------ the author -- */

/**
 * A presigned PUT for the identity document.
 *
 * The key is minted here rather than accepted from the client: a caller that
 * chooses its own key chooses where in the bucket to write, and the private
 * bucket is exactly the place that must not be writable to arbitrary paths.
 */
export const startKycUpload = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const contentType = param(req.body?.contentType)
    if (!ALLOWED_DOCUMENT_TYPES.has(contentType)) {
      return res.status(400).json({
        message: 'Send a photo of your ID as a JPEG, PNG, WebP, HEIC or PDF.',
      })
    }

    /*
      A profile is NOT required to upload, only to submit.

      Author setup asks for identity before it asks for a pen name and a
      biography, which is the right order -- somebody should find out whether
      they can sell here before writing their shop window. The key is
      namespaced by user id, so nothing about it needs a profile to exist yet.
    */
    const profile = await AuthorProfile.findOne({ user: req.user.id }).select('_id status').lean()

    /*
      Nothing to prove, nothing to mint.

      Without these checks any authenticated account could mint presigned PUTs
      in a loop and write unbounded data into the private bucket. A
      query-presigned PUT cannot carry a size condition -- only a POST policy
      can -- so refusing to issue one is the control actually available here.
    */
    if (profile?.status === 'verified') {
      return res.status(409).json({ message: 'You are already verified' })
    }

    if (profile) {
      const open = await KycSubmission.exists({ author: profile._id, status: 'pending' })
      if (open) {
        return res.status(409).json({ message: 'Your last submission is still being reviewed' })
      }
    }

    const key = buildKey('kyc', req.user.id, EXTENSION_FOR[contentType] ?? 'bin')

    /*
      Written down before the URL is handed out.

      An upload the author never submits would otherwise be invisible: the
      retention sweep walks submissions, so an abandoned photograph of a
      passport would sit in the bucket with nothing pointing at it, forever.
    */
    await KycUpload.create({
      user: new Types.ObjectId(req.user.id),
      key,
      purgeAfter: new Date(Date.now() + KYC_UPLOAD_GRACE_HOURS * 60 * 60 * 1000),
    })

    const uploadUrl = await presignPrivatePut(key, contentType)

    // The key comes back so the client can hand it to `submitKyc`. It is not a
    // URL and reveals nothing: without credentials it opens nothing at all.
    return res.json({ uploadUrl, method: 'PUT', key, contentType })
  } catch (error) {
    return serverError(res, 'kyc request failed', error)
  }
}

/**
 * Files the submission and puts the author in the queue.
 *
 * Deliberately refuses while one is already pending. The unique partial index
 * is the real guarantee — two taps on Submit race, and only one row can exist
 * — but answering plainly here is kinder than a duplicate-key error.
 */
export const submitKyc = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const idType = param(req.body?.idType) as KycIdType
    const legalName = param(req.body?.legalName)
    const documentKey = param(req.body?.documentKey)
    const publishedWorkUrl = param(req.body?.publishedWorkUrl)

    if (!KYC_ID_TYPES.includes(idType)) {
      return res.status(400).json({ message: 'Choose which kind of ID you are sending' })
    }
    if (legalName.length < 2) {
      return res.status(400).json({ message: 'Enter the name exactly as it appears on the ID' })
    }
    if (!documentKey) {
      return res.status(400).json({ message: 'Upload a photo of your ID first' })
    }

    /*
      The key must match exactly what we mint, for this user.

      A prefix check was not enough: `kyc/<me>/../../kyc/<someone-else>/x.jpg`
      starts with the right thing and would be stored verbatim. It happens not
      to yield a cross-read today only because HTTP clients normalise `../`
      out of the path and break the signature -- which is a client-side quirk,
      not a control. The full shape leaves nothing to a quirk.
    */
    const MINTED_KEY = new RegExp(`^kyc/${req.user.id}/[0-9a-f-]{36}\.[a-z0-9]{1,5}$`)
    if (!MINTED_KEY.test(documentKey)) {
      return res.status(400).json({ message: 'That document does not belong to this account' })
    }

    /*
      And it must actually be there.

      The shape alone proves nothing: an author can skip the upload entirely
      and post a plausible key. A reviewer would then spend an audited look on
      a URL that 404s, and `hasDocument` in the queue would be a lie.
    */
    if (!(await privateObjectExists(documentKey))) {
      return res.status(400).json({ message: 'Upload a photo of your ID first' })
    }

    const profile = await AuthorProfile.findOne({ user: req.user.id })
    if (!profile) return res.status(404).json({ message: 'Create your author profile first' })
    if (profile.status === 'verified') {
      return res.status(409).json({ message: 'You are already verified' })
    }

    const open = await KycSubmission.findOne({ author: profile._id, status: 'pending' })
      .select('_id')
      .lean()
    if (open) {
      return res.status(409).json({ message: 'Your last submission is still being reviewed' })
    }

    let submission
    try {
      submission = await KycSubmission.create({
        author: profile._id,
        user: new Types.ObjectId(req.user.id),
        idType,
        legalName,
        documentKey,
        publishedWorkUrl: publishedWorkUrl || undefined,
        status: 'pending',
        /*
          A backstop, replaced by the real deadline when a decision is made.

          Without one, a submission that is never decided keeps its identity
          document for the life of the bucket -- and "never decided" is not
          hypothetical: an author approved through the older verification
          route leaves this row pending forever.
        */
        documentPurgeAfter: new Date(
          Date.now() + KYC_DOCUMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
        ),
      })
    } catch (error) {
      // The index caught a second tap that passed the check above.
      if ((error as { code?: number })?.code === 11000) {
        return res.status(409).json({ message: 'Your last submission is still being reviewed' })
      }
      throw error
    }

    // Claimed: the submission's retention rules apply from here, so the
    // unclaimed-upload row would only duplicate them.
    await KycUpload.deleteOne({ key: documentKey })

    profile.status = 'pending'
    profile.reviewNote = undefined
    await profile.save()

    await audit(req, {
      category: 'privileged',
      action: 'author.kyc.submitted',
      target: { type: 'author', id: profile._id, label: profile.penName },
      // The ID type, never the name or the key: an audit entry is read by more
      // people than the document is.
      metadata: { idType, submissionId: String(submission._id) },
    })

    /*
      Tell the reviewers somebody is waiting.

      After the audit and not awaited.

      The ordering is not because the audit gates this -- it does not. That
      call is a plain `audit()`, which swallows its own failure; only
      `{ strict: true }` rethrows, and the one place in this repo that uses it
      is opening a document, not filing one. The submission row is its own
      record here, carrying who, when and which kind of document.

      The ordering is simply that the cheap durable thing goes first and the
      network call that must never fail a request goes last. Carries nothing
      about who submitted or what they sent -- see `notifyKycSubmitted`, which
      is contentless on purpose.
    */
    notifyKycSubmitted()

    return res.status(201).json({ status: 'pending' })
  } catch (error) {
    return serverError(res, 'kyc request failed', error)
  }
}

/** Where the author stands, for their own setup screen. */
export const myKycStatus = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const profile = await AuthorProfile.findOne({ user: req.user.id }).select('_id status').lean()
    if (!profile) return res.json({ profile: false, status: 'none' })

    const latest = await KycSubmission.findOne({ author: profile._id })
      .sort({ createdAt: -1 })
      .select('status rejectionReason createdAt reviewedAt idType')
      .lean()

    return res.json({
      profile: true,
      status: profile.status,
      submission: latest
        ? {
            status: latest.status,
            // The reason is the author's to see: they cannot fix what they are
            // not told.
            rejectionReason: latest.rejectionReason,
            idType: latest.idType,
            submittedAt: latest.createdAt,
            reviewedAt: latest.reviewedAt,
          }
        : null,
    })
  } catch (error) {
    return serverError(res, 'kyc request failed', error)
  }
}

/* ------------------------------------------------------- the reviewer ---- */

/** The queue. Oldest first, because somebody has been waiting longest. */
export const adminListKyc = async (req: Request, res: Response) => {
  try {
    // Narrowed against the known set rather than passed through: an
    // unrecognised value would otherwise become a filter that silently
    // matches nothing, and an empty queue reads as "nobody is waiting".
    const requested = param(req.query.status) || 'pending'
    const status = (['pending', 'approved', 'rejected', 'all'] as const).includes(
      requested as 'pending' | 'approved' | 'rejected' | 'all',
    )
      ? (requested as 'pending' | 'approved' | 'rejected' | 'all')
      : 'pending'

    const page = Math.max(1, Number(req.query.page) || 1)
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20))

    const filter: { status?: KycStatus } = status === 'all' ? {} : { status }

    const [rows, total] = await Promise.all([
      KycSubmission.find(filter)
        .sort({ createdAt: status === 'pending' ? 1 : -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('author', 'penName bio genres location website links status')
        .populate('user', 'username email')
        .lean(),
      KycSubmission.countDocuments(filter),
    ])

    return res.json({
      rows: rows.map((row) => ({
        _id: row._id,
        status: row.status,
        idType: row.idType,
        legalName: row.legalName,
        publishedWorkUrl: row.publishedWorkUrl,
        submittedAt: row.createdAt,
        reviewedAt: row.reviewedAt,
        rejectionReason: row.rejectionReason,
        author: row.author,
        account: row.user,
        /*
          Whether a document is still there, not the key itself.

          The key is the address of somebody's passport. It is never sent to a
          list screen; opening one is a separate, audited request.
        */
        hasDocument: Boolean(row.documentKey) && !row.documentPurgedAt,
      })),
      page,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    })
  } catch (error) {
    return serverError(res, 'kyc request failed', error)
  }
}

/**
 * Opens one identity document, and records that it was opened.
 *
 * The audit entry is written BEFORE the URL is minted. If the write fails the
 * reviewer does not get the link — an unaccountable look at somebody's
 * passport is worse than a reviewer being told to try again.
 */
export const adminViewKycDocument = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const submissionId = param(req.params.submissionId)
    if (!Types.ObjectId.isValid(submissionId)) {
      return res.status(400).json({ message: 'No such submission' })
    }

    const submission = await KycSubmission.findById(submissionId)
      .populate('author', 'penName')
      .lean()
    if (!submission) return res.status(404).json({ message: 'No such submission' })

    if (!submission.documentKey || submission.documentPurgedAt) {
      return res.status(410).json({
        message: 'That document has been deleted under our retention policy.',
      })
    }

    const author = submission.author as unknown as { _id?: unknown; penName?: string }

    /*
      `strict`, so a failed write actually stops the look.

      Without it `audit()` swallows its own errors and resolves, which made
      the ordering here decorative: during any window where the audit write
      was failing -- a primary stepping down, a write-concern timeout -- every
      request in that window still returned a working URL to somebody's
      passport, with no record anywhere but stdout.
    */
    try {
      await audit(
        req,
        {
          category: 'privileged',
          action: 'author.kyc.document.viewed',
          target: { type: 'author', id: author?._id ?? submission.author, label: author?.penName },
          metadata: { submissionId: String(submission._id), idType: submission.idType },
        },
        { strict: true },
      )
    } catch {
      return res.status(503).json({
        message: 'We could not record this access, so the document was not opened. Try again.',
      })
    }

    const url = await presignPrivateGet(submission.documentKey)

    // Two minutes, and the client is told so it can say as much rather than
    // showing a broken image when the reviewer comes back from lunch.
    return res.json({ url, expiresInSeconds: 120 })
  } catch (error) {
    return serverError(res, 'kyc request failed', error)
  }
}

/** Approve or reject, with a reason the author can act on. */
export const adminDecideKyc = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const approve = req.body?.approve === true
    const reason = param(req.body?.reason)

    if (!approve && reason.length < 4) {
      // A rejection without a reason is a dead end: the author cannot fix what
      // they have not been told.
      return res.status(400).json({ message: 'Say why, so the author can put it right' })
    }

    const decideId = param(req.params.submissionId)
    if (!Types.ObjectId.isValid(decideId)) {
      return res.status(400).json({ message: 'No such submission' })
    }

    const submission = await KycSubmission.findById(decideId)
    if (!submission) return res.status(404).json({ message: 'No such submission' })
    if (submission.status !== 'pending') {
      return res.status(409).json({ message: 'That submission has already been decided' })
    }

    const profile = await AuthorProfile.findById(submission.author)
    if (!profile) return res.status(404).json({ message: 'That author profile is gone' })

    submission.status = approve ? 'approved' : 'rejected'
    submission.reviewedBy = new Types.ObjectId(req.user.id)
    submission.reviewedAt = new Date()
    if (!approve) submission.rejectionReason = reason

    /*
      The document's clock starts at the decision, not at submission.

      Kept long enough to answer a dispute about this decision, then removed
      by the retention sweep. The row survives either way, so who decided what
      stays answerable after the document itself is gone.
    */
    submission.documentPurgeAfter = new Date(
      Date.now() + KYC_DOCUMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    )
    await submission.save()

    profile.status = approve ? 'verified' : 'rejected'
    profile.reviewNote = approve ? undefined : reason
    profile.reviewedBy = new Types.ObjectId(req.user.id)
    profile.reviewedAt = new Date()
    await profile.save()

    await audit(req, {
      category: 'privileged',
      action: approve ? 'author.kyc.approved' : 'author.kyc.rejected',
      target: { type: 'author', id: profile._id, label: profile.penName },
      metadata: { submissionId: String(submission._id), ...(approve ? {} : { reason }) },
    })

    /*
      Telling them is the point of the decision.

      Swallowed on failure: the decision has been made and recorded, and
      failing to record it because an email bounced would be absurd.
    */
    try {
      const account = await User.findById(submission.user).select('_id').lean()
      if (account) {
        await notify({
          user: String(account._id),
          type: approve ? 'AUTHOR_VERIFIED' : 'AUTHOR_VERIFICATION_REJECTED',
          category: 'system',
          priority: approve ? 'normal' : 'high',
          title: approve ? 'You are a verified author' : 'We could not verify you yet',
          message: approve
            ? 'You can publish books on ReadHub now.'
            : `${reason} You can send your details again once that is sorted.`,
          actionRoute: '/profile',
          dedupeKey: `kyc:${submission._id}:${submission.status}`,
        })
      }
    } catch (error) {
      console.error('[kyc] could not notify the author of a decision', error)
    }

    return res.json({ status: submission.status })
  } catch (error) {
    return serverError(res, 'kyc request failed', error)
  }
}
