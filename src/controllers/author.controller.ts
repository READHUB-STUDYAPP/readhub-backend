import type { Request, Response } from 'express'

import AuthorFollow from '../models/authorFollow.js'
import AuthorProfile from '../models/authorProfile.js'
import KycSubmission from '../models/kycSubmission.js'
import { audit } from '../services/audit.js'
import Book, { approvedListingFilter } from '../models/Books.js'
import { currentCommissionBps, splitPrice } from '../models/commissionSetting.js'
import { isSupportedCurrency } from '../models/money.js'
import BookReview from '../models/bookReview.js'
import ReadingSession from '../models/readingSession.js'
import User from '../models/User.js'
import { notifyMany } from '../services/notification.service.js'

/**
 * Author Space: profiles, listings, followers and reviews.
 *
 * Selling is deliberately absent. Listings carry a price so the data is ready,
 * but nothing here takes money -- payments are their own piece of work with
 * their own review, and a half-built checkout is worse than none.
 *
 * A listing is now reviewed before readers see it. The author writes it here;
 * an administrator decides it in `listingAdmin.controller`. Everything a buyer
 * could reach filters on `approvedListingFilter`, which is the only place that
 * answers "may this be seen".
 *
 * The statistics an author sees are aggregates over their own books. No
 * endpoint here returns who read what: the PRD is explicit that an author
 * should not learn a reader's private behaviour merely because that reader
 * opened their book.
 */

const errMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error')

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

/* -------------------------------------------------------------- profiles */

/** The caller's own author profile, created on first visit to the space. */
export const getMyAuthorProfile = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const profile = await AuthorProfile.findOne({ user: req.user.id }).lean()
    return res.json(profile ?? null)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

export const upsertAuthorProfile = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const { penName, bio, photoUrl, genres, location, website, links } = req.body
    if (!penName || String(penName).trim().length === 0) {
      return res.status(400).json({ message: 'A pen name is required' })
    }

    const existing = await AuthorProfile.findOne({ user: req.user.id })

    // Editing a verified profile does not silently revoke verification -- the
    // claim that was checked was authorship, and a changed bio does not undo
    // it. A changed pen name does, because that is the name that was verified.
    const renamed = existing && existing.penName !== String(penName).trim()
    const status =
      existing?.status === 'verified' && renamed ? 'pending' : existing?.status ?? 'unverified'

    const profile = await AuthorProfile.findOneAndUpdate(
      { user: req.user.id },
      {
        $set: {
          penName: String(penName).trim(),
          bio,
          photoUrl,
          genres: Array.isArray(genres) ? genres : [],
          location,
          website,
          links: Array.isArray(links) ? links : [],
          status,
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    )

    return res.json(profile)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/** Ask a human to check that this person wrote these books. */
export const requestVerification = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const profile = await AuthorProfile.findOne({ user: req.user.id })
    if (!profile) return res.status(404).json({ message: 'Create your author profile first' })
    if (profile.status === 'verified') return res.json(profile)

    profile.status = 'pending'
    profile.reviewNote = undefined
    await profile.save()

    return res.json(profile)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/** A public author page. Only verified authors have one. */
export const getAuthor = async (req: Request, res: Response) => {
  try {
    const authorId = param(req.params.authorId)

    const profile = await AuthorProfile.findOne({ _id: authorId, status: 'verified' }).lean()
    if (!profile) return res.status(404).json({ message: 'Author not found' })

    // Approved listings only. A book waiting on review, or turned down, is
    // not on this page -- which is the whole point of there being a review.
    const books = await Book.find({
      authorProfile: profile._id,
      isPublic: true,
      ...approvedListingFilter,
    })
      .sort({ listedAt: -1 })
      .select('title coverImageUrl synopsis genre pages priceMinor currency ratingSum ratingCount')
      .lean()

    const following = req.user?.id
      ? Boolean(await AuthorFollow.findOne({ author: profile._id, user: req.user.id }).lean())
      : false

    return res.json({
      ...profile,
      following,
      books: books.map((book) => ({
        ...book,
        rating: book.ratingCount ? book.ratingSum / book.ratingCount : null,
      })),
    })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

export const listAuthors = async (req: Request, res: Response) => {
  try {
    const { q } = req.query
    const filter: Record<string, unknown> = { status: 'verified' }
    if (q && String(q).trim()) filter.$text = { $search: String(q).trim() }

    const authors = await AuthorProfile.find(filter)
      .sort({ followerCount: -1 })
      .limit(30)
      .select('penName bio photoUrl genres followerCount bookCount')
      .lean()

    return res.json(authors)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/* ------------------------------------------------------------- following */

export const followAuthor = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const authorId = param(req.params.authorId)
    const author = await AuthorProfile.findById(authorId).lean()
    if (!author) return res.status(404).json({ message: 'Author not found' })

    const existing = await AuthorFollow.findOne({ author: authorId, user: req.user.id })
    if (existing) {
      await AuthorFollow.deleteOne({ _id: existing._id })
      await AuthorProfile.updateOne({ _id: authorId }, { $inc: { followerCount: -1 } })
      return res.json({ following: false })
    }

    await AuthorFollow.create({ author: authorId, user: req.user.id })
    await AuthorProfile.updateOne({ _id: authorId }, { $inc: { followerCount: 1 } })
    return res.json({ following: true })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/* -------------------------------------------------------------- listings */

/**
 * A price, and what the author would actually keep.
 *
 * Computed here and never in the pricing screen. The split is the platform's
 * side of a deal with the author, so the number they agree to has to be the
 * number the server produced -- a figure worked out in the client can drift
 * from it after a release, and the author would be reading a promise nobody
 * made. It is also the only way that screen learns the current rate at all.
 */
export const getPriceSplit = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const price = readPriceMinor(req.query.priceMinor)
    if ('error' in price) return res.status(400).json({ message: price.error })

    const currency = param(req.query.currency) || 'NGN'
    if (!isSupportedCurrency(currency)) {
      return res.status(400).json({ message: 'That currency is not supported' })
    }

    const split = splitPrice(price.value, await currentCommissionBps())

    return res.json({ ...split, currency })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/**
 * Reads a price out of a request.
 *
 * Zero is allowed and is not the same as absent: a free book is a listing an
 * author meant to make. Everything else is refused rather than coerced --
 * rounding a price the author did not mean to type is how somebody ends up
 * selling a book for one kobo and finding out from a reader.
 */
function readPriceMinor(input: unknown): { value: number } | { error: string } {
  if (input === undefined || input === null || input === '') {
    return { error: 'A price is required. Use 0 for a free book.' }
  }

  const value = Number(input)
  if (!Number.isSafeInteger(value)) {
    return { error: 'A price is a whole number of minor units (kobo), not a decimal' }
  }
  if (value < 0) return { error: 'A price cannot be negative. Use 0 for a free book.' }

  return { value }
}

/**
 * Put one of the author's own books in front of readers.
 *
 * The book must already exist and belong to them -- a listing describes a book
 * rather than creating one, so the upload path stays the single way a file
 * enters ReadHub.
 *
 * Submitting no longer publishes. The listing goes to `pending` and waits for
 * an administrator; `isPublic` is raised by the approval, not by this. Readers
 * were previously shown a book the moment its author pressed save, which left
 * nothing at all between an arbitrary file at an arbitrary price and the
 * catalogue.
 *
 * What this never does is LOWER `isPublic`. An author may list a book they had
 * already shared as an ordinary reader, and a new review step is not a reason
 * to withdraw something that was already out there.
 */
export const listBook = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const profile = await AuthorProfile.findOne({ user: req.user.id })
    if (!profile) return res.status(404).json({ message: 'Create your author profile first' })
    if (profile.status !== 'verified') {
      return res.status(403).json({ message: 'Your author profile is not verified yet' })
    }

    const { bookId, synopsis, genre, language, readingLevel, priceMinor, currency } = req.body

    const book = await Book.findOne({ _id: bookId, uploadedBy: req.user.id })
    if (!book) return res.status(404).json({ message: 'Book not found' })

    if (currency !== undefined && !isSupportedCurrency(currency)) {
      return res.status(400).json({ message: 'That currency is not supported' })
    }

    let nextPrice = book.priceMinor
    if (priceMinor !== undefined) {
      const parsed = readPriceMinor(priceMinor)
      if ('error' in parsed) return res.status(400).json({ message: parsed.error })
      nextPrice = parsed.value
    }

    /*
      Whether a reviewer would have to look again.

      An author editing their own blurb should not knock a live book off sale,
      so an unchanged resubmission keeps the state it had. A changed price or
      description does go back to the queue: an approval that survived any
      later edit would mean approving one book and then selling a different
      one at a different price, which is the obvious way around the review.
    */
    const changed =
      book.synopsis !== synopsis ||
      book.genre !== genre ||
      book.language !== language ||
      book.readingLevel !== readingLevel ||
      book.priceMinor !== nextPrice ||
      (currency !== undefined && book.currency !== currency)

    const previousStatus = book.listingStatus
    const wasLive = previousStatus === 'approved' || previousStatus === undefined
    const asDraft = req.body?.draft === true

    book.authorProfile = profile._id
    book.synopsis = synopsis
    book.genre = genre
    book.language = language
    book.readingLevel = readingLevel
    book.priceMinor = nextPrice
    if (currency) book.currency = currency
    if (!book.listedAt) book.listedAt = new Date()

    let submitted = false
    if (asDraft) {
      book.listingStatus = 'draft'
      book.listingRejectionReason = undefined
    } else if (wasLive && !changed) {
      /*
        Left exactly as it was, status included.

        A listing that predates review carries no status at all, and writing
        'approved' onto it here would be this code deciding something a human
        never did. Absent stays absent, and `approvedListingFilter` already
        treats it as visible.
      */
    } else {
      book.listingStatus = 'pending'
      book.listingSubmittedAt = new Date()
      book.listingRejectionReason = undefined
      book.listingReviewedAt = undefined
      book.listingReviewedBy = undefined
      submitted = true
    }

    await book.save()

    await AuthorProfile.updateOne(
      { _id: profile._id },
      { $set: { bookCount: await Book.countDocuments({ authorProfile: profile._id }) } },
    )

    if (submitted) {
      await audit(req, {
        category: 'activity',
        action: 'book.listing.submitted',
        target: { type: 'book', id: book._id, label: book.title },
        metadata: {
          priceMinor: book.priceMinor,
          currency: book.currency,
          // What it was before, so a resubmission after a rejection is
          // distinguishable from a first submission in the log.
          previousStatus: previousStatus ?? 'none',
        },
      })
    }

    /*
      Followers are told at approval, not here.

      This used to announce the book to every follower the instant it was
      saved. With a queue in front of the catalogue that would be an
      announcement of something nobody can open, and if the listing were then
      rejected there would be no way to take the announcement back.
    */

    return res.json(book)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/**
 * The author withdraws their own listing.
 *
 * It stops being offered and nothing else happens. The book stays, the file
 * stays, and every reader who already has a copy keeps it -- copies are
 * separate documents in their own libraries and are not touched here. Taking
 * a book off sale is a decision about the shop, never about the people who
 * already walked out with it.
 *
 * 'delisted' rather than back to 'draft', because the two are different
 * questions later: a draft was never reviewed, a delisted listing was.
 */
export const unlistBook = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const bookId = param(req.params.bookId)
    const book = await Book.findOneAndUpdate(
      { _id: bookId, uploadedBy: req.user.id },
      { $set: { isPublic: false, listingStatus: 'delisted' }, $unset: { listedAt: 1 } },
      { new: true },
    )
    if (!book) return res.status(404).json({ message: 'Book not found' })

    await audit(req, {
      category: 'activity',
      action: 'book.listing.withdrawn',
      target: { type: 'book', id: book._id, label: book.title },
    })

    return res.json({ message: 'No longer listed' })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/* --------------------------------------------------------------- reviews */

export const listReviews = async (req: Request, res: Response) => {
  try {
    const bookId = param(req.params.bookId)

    const reviews = await BookReview.find({ book: bookId, deletedAt: { $exists: false } })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean()

    const book = await Book.findById(bookId).select('ratingSum ratingCount').lean()

    return res.json({
      reviews,
      average: book?.ratingCount ? book.ratingSum / book.ratingCount : null,
      count: book?.ratingCount ?? 0,
    })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/**
 * Leave or change a review.
 *
 * The book's running total is adjusted by the difference rather than recounted,
 * so a book with thousands of reviews does not re-read them to show a star
 * rating.
 */
export const upsertReview = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const bookId = param(req.params.bookId)
    const rating = Number(req.body?.rating)
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: 'A rating is a whole number from 1 to 5' })
    }

    const book = await Book.findById(bookId)
    if (!book) return res.status(404).json({ message: 'Book not found' })

    const user = await User.findById(req.user.id).select('username').lean()
    const existing = await BookReview.findOne({ book: bookId, user: req.user.id })

    if (existing) {
      const delta = rating - existing.rating
      existing.rating = rating
      existing.body = req.body?.body
      await existing.save()
      if (delta !== 0) await Book.updateOne({ _id: bookId }, { $inc: { ratingSum: delta } })
      return res.json(existing)
    }

    const review = await BookReview.create({
      book: bookId,
      user: req.user.id,
      reviewerName: user?.username ?? 'A reader',
      rating,
      body: req.body?.body,
    })
    await Book.updateOne({ _id: bookId }, { $inc: { ratingSum: rating, ratingCount: 1 } })

    return res.status(201).json(review)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/* ------------------------------------------------------------- dashboard */

/**
 * What an author is allowed to know.
 *
 * Totals across their own books: how many people opened them, how far they got
 * on average, how long they spent. Aggregated in the database, and never joined
 * back to a person -- which is the line the PRD draws.
 */
export const getAuthorDashboard = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const profile = await AuthorProfile.findOne({ user: req.user.id }).lean()
    if (!profile) return res.status(404).json({ message: 'Create your author profile first' })

    const books = await Book.find({ authorProfile: profile._id })
      .select(
        'title pages ratingSum ratingCount listedAt priceMinor currency listingStatus listingRejectionReason listingSubmittedAt',
      )
      .lean()

    const bookIds = books.map((book) => book._id)

    const [sessions] = await ReadingSession.aggregate<{
      readers: number
      sessions: number
      pages: number
    }>([
      { $match: { book: { $in: bookIds } } },
      {
        $group: {
          _id: null,
          readers: { $addToSet: '$user' },
          sessions: { $sum: 1 },
          pages: { $sum: '$pagesRead' },
        },
      },
      {
        $project: {
          readers: { $size: '$readers' },
          sessions: 1,
          pages: 1,
        },
      },
    ])

    return res.json({
      profile,
      totals: {
        books: books.length,
        followers: profile.followerCount,
        readers: sessions?.readers ?? 0,
        sessions: sessions?.sessions ?? 0,
        pagesRead: sessions?.pages ?? 0,
      },
      books: books.map((book) => ({
        _id: book._id,
        title: book.title,
        pages: book.pages,
        rating: book.ratingCount ? book.ratingSum / book.ratingCount : null,
        ratingCount: book.ratingCount,
        listedAt: book.listedAt,
        priceMinor: book.priceMinor,
        currency: book.currency,
        /*
          Where each listing stands, and why if it was turned down. An author
          whose book is sitting in a queue has no other way to find out, and a
          rejection the author is never shown is a rejection they cannot fix.

          Absent means it was listed before review existed, so it reads as
          approved here for the same reason it is visible to readers.
        */
        listingStatus: book.listingStatus ?? 'approved',
        listingSubmittedAt: book.listingSubmittedAt,
        listingRejectionReason: book.listingRejectionReason,
      })),
    })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/* ------------------------------------------------------------ admin side */

/** The verification queue, for the existing admin panel. */
export const listPendingAuthors = async (_req: Request, res: Response) => {
  try {
    const pending = await AuthorProfile.find({ status: 'pending' })
      .sort({ updatedAt: 1 })
      .populate('user', 'username email')
      .lean()
    return res.json(pending)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

export const decideAuthorVerification = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const authorId = param(req.params.authorId)
    const approve = req.body?.approve === true

    const profile = await AuthorProfile.findById(authorId)
    if (!profile) return res.status(404).json({ message: 'Author not found' })

    /*
      Verification needs an approved identity submission. Always.

      This handler predates KYC and used to set `verified` on nothing but a
      pen name and a biography. Left as it was it made the whole feature
      optional: an administrator who is denied `authors.verify` -- and so
      cannot open a document or decide on one -- could reach this route
      instead and verify the same author anyway, leaving no audit entry.

      Rejection stays available: refusing somebody never needed a document.
    */
    if (approve) {
      const approved = await KycSubmission.exists({ author: profile._id, status: 'approved' })
      if (!approved) {
        return res.status(409).json({
          message:
            'This author has not had an identity submission approved. Review it under author verification.',
        })
      }
    }

    profile.status = approve ? 'verified' : 'rejected'
    profile.reviewNote = req.body?.note
    profile.reviewedBy = req.user.id as never
    profile.reviewedAt = new Date()
    await profile.save()

    // Audited like every other privileged decision. This route previously
    // changed an author's standing and left no trace at all.
    await audit(req, {
      category: 'privileged',
      action: approve ? 'author.kyc.approved' : 'author.kyc.rejected',
      target: { type: 'author', id: profile._id, label: profile.penName },
      metadata: { via: 'legacy-verification-route' },
    })

    await notifyMany([profile.user], {
      type: 'SYSTEM_ALERT',
      category: 'system',
      priority: 'high',
      title: approve ? 'Your author profile is verified' : 'Your author profile needs changes',
      message: approve
        ? 'You can now list books on ReadHub.'
        : profile.reviewNote ?? 'Please review the details on your profile and submit again.',
      actionRoute: 'author-space',
    })

    return res.json(profile)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}
