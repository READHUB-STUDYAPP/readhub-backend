import mongoose, { Schema, Document, Model } from 'mongoose'

/**
 * Every message Flutterwave has ever sent us, written down before it is acted on.
 *
 * Two jobs, and both matter.
 *
 * It is the replay guard: the unique key is what makes handling a webhook
 * idempotent. A provider that retries -- and Flutterwave does, on any non-2xx,
 * and sometimes on a 2xx it did not hear -- cannot make us grant the same thing
 * twice, because the second insert loses to the index.
 *
 * And it is the audit trail. When a reader says they paid and the app disagrees,
 * this is the record of what we were actually told and when. The raw payload is
 * kept verbatim rather than parsed into our own shape, because the whole point
 * is to know what *they* said, not what we understood.
 */

export interface IPaymentEvent extends Document {
  /**
   * Unique per delivered event.
   *
   * Flutterwave does not send a dependable event id of its own, so this is
   * composed from the kind of event and the transaction it concerns -- which is
   * what actually has to be unique for processing to be idempotent.
   */
  dedupeKey: string
  source: 'webhook' | 'verify' | 'reconciliation'
  eventType: string
  /** Our reference, when the payload carries one. */
  txRef?: string
  flwTransactionId?: string
  /** Verbatim. Never the parsed version. */
  payload: unknown
  /** Set once acted on. A row without it was received but not yet handled. */
  processedAt?: Date
  /** Why handling it failed, if it did. The row stays either way. */
  error?: string
  createdAt: Date
}

const paymentEventSchema = new Schema<IPaymentEvent>(
  {
    dedupeKey: { type: String, required: true, unique: true },
    source: { type: String, required: true, enum: ['webhook', 'verify', 'reconciliation'] },
    eventType: { type: String, required: true },
    txRef: { type: String, index: true },
    flwTransactionId: { type: String, index: true },
    payload: { type: Schema.Types.Mixed },
    processedAt: { type: Date },
    error: { type: String, maxlength: 1000 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)

// Anything received but never handled -- the queue a human should look at.
paymentEventSchema.index({ processedAt: 1, createdAt: 1 })

const PaymentEvent: Model<IPaymentEvent> = mongoose.model<IPaymentEvent>(
  'PaymentEvent',
  paymentEventSchema,
)

export default PaymentEvent
