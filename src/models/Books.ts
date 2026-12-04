import mongoose, { Schema, Document, Model, Types, type QueryFilter } from 'mongoose'

export type BookStatus = 'reading' | 'completed' | 'plan to read'

/**
 * Where a book's listing stands with review.
 *
 * A listing is a book offered to readers by its author, and from here on it
 * reaches them only once a human has looked at it. The states are the review's
 * own, not the book's: the book and everybody's copies of it exist throughout.
 *
 *   draft      the author is still writing it. Nobody else sees it.
 *   pending    submitted, waiting for an administrator.
 *   approved   checked. The only state a buyer ever sees.
 *   rejected   turned down, with a reason the author is told.
 *   delisted   withdrawn after approval, by the author or by us. Readers who
 *              already have the book keep it -- see `unlistBook`.
 */
export const BOOK_LISTING_STATUSES = [
  'draft',
  'pending',
  'approved',
  'rejected',
  'delisted',
] as const

export type BookListingStatus = (typeof BOOK_LISTING_STATUSES)[number]

/**
 * Matches the listings a buyer may see.
 *
 * The `$exists: false` arm is the part that matters. Listings made before
 * review existed carry no status, and they are already in front of readers.
 * Filtering on `listingStatus: 'approved'` alone would have made every one of
 * them vanish the moment this deployed -- a review queue is not a reason to
 * take away something somebody already had. New listings are written with an
 * explicit status, so the exemption only ever covers the ones that predate it.
 */
export const approvedListingFilter: QueryFilter<IBook> = {
  $or: [{ listingStatus: 'approved' }, { listingStatus: { $exists: false } }],
}

/**
 * Matches a book that is actually on sale in the shop.
 *
 * `approvedListingFilter` is NOT this, and reading it as though it were is a
 * mistake worth spelling out, because the shop made it. That filter answers
 * one question -- has review passed? -- and its grandfather arm,
 * `listingStatus: { $exists: false }`, matches every document that was never
 * a listing at all: every reader's private upload, and every copy handed to a
 * buyer. Used bare, it offered the whole `books` collection for sale.
 *
 * Every other caller in this codebase supplies the missing half.
 * `publicListingsOf` adds the author and `isPublic`; `freeToAddFilter` adds
 * `isPublic` and excludes anything priced. This is that half, named once, so
 * the next surface does not have to remember to reassemble it.
 *
 * The three parts are each load-bearing: `authorProfile` says a human listed
 * it, `isPublic` says approval actually published it, and a price above zero
 * says it is for sale rather than given away.
 */
export const onSaleFilter: QueryFilter<IBook> = {
  authorProfile: { $exists: true },
  isPublic: true,
  priceMinor: { $gt: 0 },
  ...approvedListingFilter,
}

/** A listing a human looked at and refused. Never in front of a reader again. */
const REFUSED_LISTING = {
  listingStatus: { $in: ['rejected', 'delisted'] as BookListingStatus[] },
}

/**
 * A listing that review has not passed, and that only review ever made public.
 *
 * The second half is the part that took a bug to learn. `isPublic` has two
 * possible authors: the review, and the reader who shared their own upload
 * before ever listing it. Lowering it on every undecided listing would take
 * away a share the reader made themselves, which nobody asked us to touch;
 * leaving it raised on all of them lets an approval that was later withdrawn
 * go on being visible. `listingRaisedPublic` records which of the two put it
 * there, so only the review's own doing is undone.
 */
const AWAITING_REVIEW = {
  listingStatus: { $in: ['draft', 'pending'] as BookListingStatus[] },
  listingRaisedPublic: true,
}

/**
 * A book that is being SOLD, not shared.
 *
 * Explore hands out permanent free copies of whatever it shows. A priced
 * listing in that stream is a paid book given away, so it is excluded until
 * there is a purchase path to send a reader down instead.
 */
const FOR_SALE = { authorProfile: { $exists: true }, priceMinor: { $gt: 0 } }

/**
 * Matches the books Explore may show, and that a reader may take a free copy of.
 *
 * Every reader-facing surface outside an author's own page keys on this rather
 * than on `isPublic` alone. `isPublic` is a flag approval raises, so a surface
 * that reads it by itself shows books review turned down, books review has not
 * seen, and books that are for sale -- and `addToLibrary` then copies the
 * file, free and permanently, to whoever asked.
 */
export const freeToAddFilter: QueryFilter<IBook> = {
  isPublic: true,
  $nor: [REFUSED_LISTING, AWAITING_REVIEW, FOR_SALE],
}

/**
 * Whether this book is an author's listing with a price on it.
 *
 * Checked again after a document has been read, so a reader asking for one by
 * id is told it is for sale rather than told it does not exist.
 */
export function isPaidListing(
  book: Pick<IBook, 'authorProfile' | 'priceMinor'> | null | undefined,
): boolean {
  return Boolean(book?.authorProfile) && (book?.priceMinor ?? 0) > 0
}

/**
 * The most a listing may cost, in minor units. ~5,000,000 major units.
 *
 * An upper bound and not a business opinion about book prices. Without one a
 * price of `Number.MAX_SAFE_INTEGER` is accepted, `price * bps` leaves double
 * precision inside `splitPrice`, and the split it returns is arithmetic nobody
 * can audit -- 100% commission paying out one kobo, on a listing of ninety
 * trillion naira that was a typo in the first place.
 */
export const MAX_PRICE_MINOR = 500_000_000

export interface IBook extends Document {
  title: string
  coverImageUrl: string
  fileUrl: string
  pages: number
  uploadedBy: Types.ObjectId
  lastPageRead: number
  status: BookStatus
  /** Opt-in: shared with every reader, and eligible for Trending. */
  isPublic: boolean
  /**
   * Set when this book is listed by a verified author rather than uploaded by
   * a reader for themselves. The listing fields below only mean anything when
   * it is present.
   */
  authorProfile?: Types.ObjectId
  /** Shown on the listing; the author's own description of the book. */
  synopsis?: string
  genre?: string
  language?: string
  readingLevel?: string
  /**
   * Price in minor units (kobo), with the currency beside it.
   *
   * Stored now and charged later: payments are a separate piece of work, so a
   * listing may carry a price while every book remains free to add. Integer
   * minor units rather than a float, because money in a float is a rounding
   * bug waiting for a busy day.
   */
  priceMinor?: number
  currency?: string
  listedAt?: Date
  /**
   * Review state of the listing. Only meaningful beside `authorProfile`: a
   * reader's own upload is not a listing and never carries one.
   */
  listingStatus?: BookListingStatus
  /** When the author last sent it for review. Resets on every resubmission. */
  listingSubmittedAt?: Date
  listingReviewedAt?: Date
  listingReviewedBy?: Types.ObjectId
  /** Why it was turned down. For the author to act on, never shown to readers. */
  listingRejectionReason?: string
  /**
   * True when it was the APPROVAL that made this book public.
   *
   * Absent or false means the uploader had already shared it as an ordinary
   * reader, and a later rejection leaves that share alone: what was refused
   * was the offer to sell, not the sharing somebody did for themselves.
   */
  listingRaisedPublic?: boolean
  /** Running aggregate of bookReview, so a listing need not count them. */
  ratingSum: number
  ratingCount: number
  /** Set when this copy came from another reader's public book. */
  sourceBookId?: Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

const bookSchema = new Schema<IBook>(
  {
    title: {
      type: String,
      required: true,
      index: true,
    },

    coverImageUrl: {
      type: String,
      required: true,
    },
    fileUrl: {
      type: String,
      required: true,
    },
    pages: {
      type: Number,
      required: true,
    },

    uploadedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    lastPageRead: {
      type: Number,
      default: 0,
    },
    // Off unless the uploader turns it on. A book is someone's document until
    // they say otherwise, so sharing is never a default and never implicit.
    authorProfile: { type: Schema.Types.ObjectId, ref: 'AuthorProfile', index: true },
    synopsis: { type: String, maxlength: 4000 },
    genre: { type: String, trim: true },
    language: { type: String, trim: true },
    readingLevel: { type: String, trim: true },
    /*
      Zero is a price, not a missing one. A free book is a listing an author
      meant to make, so the floor is 0 rather than 1, and the integer check is
      explicit: `min: 0` alone would happily store 199.5 kobo.
    */
    priceMinor: {
      type: Number,
      min: 0,
      max: MAX_PRICE_MINOR,
      validate: { validator: Number.isInteger, message: 'A price is whole minor units' },
    },
    currency: { type: String, default: 'NGN' },
    listedAt: { type: Date },
    /*
      Deliberately without a schema default.

      A default would be written onto every listing that predates review the
      first time its document was saved, which is exactly the silent
      reclassification `approvedListingFilter` exists to avoid. A listing's
      status is set by the handler that put it in that state, or it is absent
      and grandfathered.
    */
    listingStatus: { type: String, enum: BOOK_LISTING_STATUSES, index: true },
    listingSubmittedAt: { type: Date },
    listingReviewedAt: { type: Date },
    listingReviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    listingRejectionReason: { type: String, maxlength: 500 },
    /*
      No default, for the same reason `listingStatus` has none: writing `false`
      onto every listing that predates review would be a claim about who made
      those books public, and we do not know.
    */
    listingRaisedPublic: { type: Boolean },
    ratingSum: { type: Number, default: 0, min: 0 },
    ratingCount: { type: Number, default: 0, min: 0 },
    isPublic: {
      type: Boolean,
      default: false,
      index: true,
    },
    // Which public book this was taken from, so a reader is not offered a title
    // they already have, and so the original can be credited.
    sourceBookId: {
      type: Schema.Types.ObjectId,
      ref: 'Book',
      index: true,
    },
    status: {
      type: String,
      enum: ['reading', 'completed', 'plan to read'],
      default: 'plan to read',
    },
  },
  { timestamps: true },
)

// The review queue: pending listings, oldest first. Without this it is a
// collection scan over every book in the system to find the handful waiting.
bookSchema.index({ listingStatus: 1, listingSubmittedAt: 1 })

/*
  One copy of a book per reader.

  The grant path created a buyer's copy by looking for one and writing if it
  found none, which a webhook and the retry sweep arriving together both pass
  -- leaving two identical rows in one library, each with its own reading
  progress. Sparse because only a copy carries a source: every original has
  none, and they must not collide with each other.
*/
bookSchema.index({ uploadedBy: 1, sourceBookId: 1 }, { unique: true, sparse: true })

const Book: Model<IBook> = mongoose.model<IBook>('Book', bookSchema)

export default Book
