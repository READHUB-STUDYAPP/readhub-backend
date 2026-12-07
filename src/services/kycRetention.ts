import KycSubmission from '../models/kycSubmission.js'
import KycUpload from '../models/kycUpload.js'
import { deletePrivateObject } from '../config/s3.js'
import { auditSystem } from './audit.js'

/**
 * Deletes identity documents once they have served their purpose.
 *
 * Holding somebody's passport photograph is justified while a decision is
 * being made and for long enough afterwards to answer a dispute about it.
 * After that it is not a record, it is a liability: every day it sits there is
 * another day it can leak, and nobody is any better off for it.
 *
 * The row is kept and only the file is removed. That distinction matters —
 * who decided what, and when, stays answerable forever; what the document
 * actually showed stops being answerable, which is the point.
 *
 * Runs on an interval rather than a TTL index because the object store and the
 * database are two different systems. A TTL index would drop the row and leave
 * the file orphaned in the bucket, unreferenced and undeletable.
 */

/** Hourly. These documents age in months; the exact minute is irrelevant. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000

/** A cap per pass, so one sweep cannot sit on the event loop for minutes. */
const BATCH = 100

export async function purgeExpiredKycDocuments(): Promise<number> {
  const due = await KycSubmission.find({
    documentKey: { $exists: true, $ne: null },
    documentPurgedAt: { $exists: false },
    documentPurgeAfter: { $lt: new Date() },
  })
    .limit(BATCH)
    .select('_id author documentKey idType')

  let purged = 0

  for (const submission of due) {
    const key = submission.documentKey
    if (!key) continue

    try {
      await deletePrivateObject(key)
    } catch (error) {
      /*
        Leave the row alone and try again next hour.

        Marking it purged after a failed delete would strand the file in the
        bucket forever with nothing left pointing at it — the one outcome
        this whole sweep exists to prevent.
      */
      console.error('[kyc] could not delete an identity document', {
        submission: String(submission._id),
        error: (error as Error).message,
      })
      continue
    }

    /*
      `$unset` the key, not just a flag.

      Once the object is gone the key is a pointer to nothing, and keeping it
      would let a later reviewer request a presigned URL for an object that no
      longer exists -- a confusing 404 where an honest "this was deleted"
      belongs.
    */
    await KycSubmission.updateOne(
      { _id: submission._id },
      { $set: { documentPurgedAt: new Date() }, $unset: { documentKey: '' } },
    )

    purged += 1

    await auditSystem({
      category: 'security',
      action: 'author.kyc.document.purged',
      target: { type: 'author', id: submission.author },
      metadata: { submissionId: String(submission._id), idType: submission.idType },
    })
  }

  return purged
}

/**
 * Deletes documents that were uploaded and never submitted.
 *
 * These are the common case, not the rare one: an author uploads a
 * photograph, decides it is blurry, uploads another, and the first is
 * abandoned. Nothing in the submissions collection points at it.
 *
 * Object first, then the row — same order and for the same reason as above.
 */
export async function purgeAbandonedKycUploads(): Promise<number> {
  const due = await KycUpload.find({ purgeAfter: { $lt: new Date() } })
    .limit(BATCH)
    .select('_id key')

  let purged = 0

  for (const upload of due) {
    try {
      await deletePrivateObject(upload.key)
    } catch (error) {
      console.error('[kyc] could not delete an abandoned upload', {
        upload: String(upload._id),
        error: (error as Error).message,
      })
      continue
    }

    await KycUpload.deleteOne({ _id: upload._id })
    purged += 1
  }

  return purged
}

/** Starts the sweep. Never throws into boot. */
export function startKycRetention(): void {
  const run = () => {
    void Promise.all([purgeExpiredKycDocuments(), purgeAbandonedKycUploads()])
      .then(([documents, uploads]) => {
        if (documents || uploads) {
          console.log('[kyc] identity documents purged', { documents, uploads })
        }
      })
      .catch((error) => console.error('[kyc] retention sweep failed', error))
  }

  /*
    First pass a few minutes in, then hourly.

    Not immediately on boot -- a deploy should not be the thing that deletes
    documents. But not only on the hourly tick either: an environment that
    redeploys more often than once an hour would never purge anything at all,
    which is precisely the environment where this matters least and the one
    where it would silently never run.

    Jittered so several replicas do not all wake together.
  */
  const firstRun = 5 * 60 * 1000 + Math.floor(Math.random() * 60 * 1000)
  const first = setTimeout(() => {
    run()
    const timer = setInterval(run, SWEEP_INTERVAL_MS)
    timer.unref?.()
  }, firstRun)
  first.unref?.()
}
