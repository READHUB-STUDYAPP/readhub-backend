import mongoose, { Schema, Document, Model, Types } from 'mongoose'

/**
 * A document that was uploaded but may never be submitted.
 *
 * `startKycUpload` mints a presigned PUT and the browser writes straight to
 * the private bucket. If the author then abandons the form, retries with a
 * better photograph, or fails any of the checks on submit, that object sits in
 * the bucket with nothing pointing at it — and the retention sweep, which
 * walks submissions, never sees it. Identity documents accumulating in a
 * bucket that nothing references is the exact outcome this whole design
 * exists to avoid.
 *
 * So every minted key is written down here first. The sweep deletes the object
 * and then the row, in that order, so a crash between the two leaves the row
 * and the next pass retries — the opposite of a TTL index, which would drop
 * the row and strand the file forever.
 *
 * A row is removed when its key is claimed by a real submission, because from
 * that moment the submission's own retention rules apply instead.
 */
export interface IKycUpload extends Document {
  user: Types.ObjectId
  key: string
  /** When an unclaimed object becomes rubbish worth deleting. */
  purgeAfter: Date
  createdAt: Date
}

/**
 * How long an unclaimed upload is kept.
 *
 * Long enough that somebody who uploads a photograph, gets interrupted and
 * comes back tomorrow still has it. Short enough that abandoned identity
 * documents do not pile up.
 */
export const KYC_UPLOAD_GRACE_HOURS = 48

const kycUploadSchema = new Schema<IKycUpload>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    key: { type: String, required: true, unique: true },
    purgeAfter: { type: Date, required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

const KycUpload: Model<IKycUpload> = mongoose.model<IKycUpload>('KycUpload', kycUploadSchema)

export default KycUpload
