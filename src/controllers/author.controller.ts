import type { Request, Response } from 'express'

import AuthorFollow from '../models/authorFollow.js'
import AuthorProfile from '../models/authorProfile.js'
import KycSubmission from '../models/kycSubmission.js'
import { audit } from '../services/audit.js'
import { notifyBookSubmitted } from '../services/notifyReviewers.js'
import Book, { approvedListingFilter, MAX_PRICE_MINOR } from '../models/Books.js'
import { currentCommissionBps, splitPrice } from '../models/commissionSetting.js'
import { isSupportedCurrency } from '../models/money.js'
import { Types } from 'mongoose'

import BookSale from '../models/bookSale.js'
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

/**
 * The listings of one author that a stranger may see.
 *
 * Written once and used by both the page and the count beside it. They
 * disagreed before: the page filtered on review, the count did not, so an
 * author whose five submissions were all rejected advertised "5 books" over a
 * page that listed none -- and the number told the public that rejected
 * submissions existed, which is the author's business and nobody else's.
 */
const publicListingsOf = <T,>(profileId: T) => ({
  authorProfile: profileId,
  isPublic: true,
  ...approvedListingFilter,
})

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
    const books = await Book.find(publicListingsOf(profile._id))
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

    /*
      An author's question, so it asks for an author.

      The rate is a commercial term between ReadHub and the people who sell
      here. `authenticate` alone let any reader with a session read it off a
      route that sits among the author-only ones, which was never the
      intention of putting it there.
    */
    const profile = await AuthorProfile.findOne({ user: req.user.id }).select('_id').lean()
    if (!profile) return res.status(404).json({ message: 'Create your author profile first' })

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
  /*
    A ceiling as well as a floor. `Number.isSafeInteger` accepts nine
    quadrillion kobo, and at that size `price * bps` inside `splitPrice`
    leaves exact double precision: the split stops being checkable arithmetic
    and starts being whatever floating point produced. The bound also catches
    the ordinary version of this, which is an author typing naira into a field
    that wants kobo.
  */
  if (value > MAX_PRICE_MINOR) {
    return { error: `A price is at most ${MAX_PRICE_MINOR} minor units. Prices are in kobo.` }
  }

  return { value }
}

/**
 * One of a listing's text fields, out of a request.
 *
 * Absent from the body means "leave what is stored": a client sending only a
 * price is editing only the price, and reading `body.synopsis` unconditionally
 * turned that into deleting the author's own description of their own book. An
 * explicit null or empty string still clears it, because that is somebody
 * choosing to remove it.
 *
 * Normalised to a trimmed string so that what is stored and what was submitted
 * are the same kind of thing when the two are compared.
 */
function readListingText(
  body: Record<string, unknown>,
  key: string,
  stored: string | undefined,
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(body ?? {}, key)) return stored

  const raw = body[key]
  if (raw === undefined || raw === null) return undefined

  const value = String(raw).trim()
  return value.length > 0 ? value : undefined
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

    const { bookId, priceMinor, currency } = req.body

    const book = await Book.findOne({ _id: bookId, uploadedBy: req.user.id })
    if (!book) return res.status(404).json({ message: 'Book not found' })

    /*
      `uploadedBy` is not ownership of the WORK, only of this row.

      Adding a book from Explore creates a real Book document owned by the
      copier, carrying the original's `fileUrl` and a `sourceBookId` pointing
      back at it. So a verified author could take somebody else's novel from
      Explore and list the copy: a reviewer would see a plausible title, cover
      and blurb with nothing at all marking it as a copy, approve it, and the
      first author's book would be on sale under the second one's pen name.
      `sourceBookId` is the one field that tells them apart, so it is checked
      here rather than left for a human to notice.
    */
    if (book.sourceBookId) {
      return res.status(400).json({
        message: 'This is a copy of somebody else’s book. List a file you uploaded yourself.',
      })
    }

    if (currency !== undefined && !isSupportedCurrency(currency)) {
      return res.status(400).json({ message: 'That currency is not supported' })
    }

    let nextPrice = book.priceMinor
    if (priceMinor !== undefined) {
      const parsed = readPriceMinor(priceMinor)
      if ('error' in parsed) return res.status(400).json({ message: parsed.error })
      nextPrice = parsed.value
    }

    const nextSynopsis = readListingText(req.body, 'synopsis', book.synopsis)
    const nextGenre = readListingText(req.body, 'genre', book.genre)
    const nextLanguage = readListingText(req.body, 'language', book.language)
    const nextReadingLevel = readListingText(req.body, 'readingLevel', book.readingLevel)
    const nextCurrency = currency ? String(currency) : book.currency

    /*
      Whether a reviewer would have to look again.

      An author editing their own blurb should not knock a live book off sale,
      so an unchanged resubmission keeps the state it had. A changed price or
      description does go back to the queue: an approval that survived any
      later edit would mean approving one book and then selling a different
      one at a different price, which is the obvious way around the review.

      Compared against the NORMALISED next values rather than the raw body.
      Mongoose casts what it stores, so a client that once sent `genre: 5`
      stored `"5"`, and `"5" !== 5` made every later identical resubmission
      look like a change -- knocking a live listing back into the queue on
      every save, for ever.
    */
    const changed =
      book.synopsis !== nextSynopsis ||
      book.genre !== nextGenre ||
      book.language !== nextLanguage ||
      book.readingLevel !== nextReadingLevel ||
      book.priceMinor !== nextPrice ||
      book.currency !== nextCurrency

    const previousStatus = book.listingStatus
    /*
      Was this already a listing before this call?

      It matters because of the grandfather arm. A listing made before review
      existed carries no status, and an unchanged resubmission of one must not
      write a decision no administrator ever made -- so absent counts as live.
      `previousStatus === undefined` on its own also made that true of a book
      that had never been listed at ALL: every listing field on a fresh upload
      is absent, so a submission that omitted them compared equal, `changed`
      was false, and the listing went live with no status, no reviewer, and
      invisible to a queue that filters on one. `authorProfile` is what
      separates the two -- a listing that predates review has it, a book being
      listed for the first time does not yet.
    */
    const wasListed = Boolean(book.authorProfile)
    const wasLive = wasListed && (previousStatus === 'approved' || previousStatus === undefined)
    /*
      Already in the queue, waiting on the same decision.

      `wasLive` covers a listing that is on sale; this covers one that is not
      yet. Both mean "an unchanged resubmission should leave it exactly where
      it is", and only the first half was written -- so an identical
      resubmission of a PENDING listing fell through to the else-arm below,
      stamped a new `listingSubmittedAt`, cleared the reviewer fields and sent
      the row to the back of an oldest-first queue. An author tapping Save
      twice pushed themselves behind everybody who submitted in between, and a
      loop could hold the queue open indefinitely.
    */
    const wasPending = wasListed && previousStatus === 'pending'
    const asDraft = req.body?.draft === true

    book.authorProfile = profile._id
    /*
      Assigned from the normalised values, and only where the author actually
      said something. These were unconditional reads of the body, so a client
      that sent nothing but a price -- which is exactly what a price edit
      looks like -- wiped the synopsis, genre, language and reading level off
      the document, then counted them as changes and sent the listing back to
      the queue. The price fields already had this treatment; the text ones
      did not, and the text is the part the author wrote.
    */
    book.synopsis = nextSynopsis
    book.genre = nextGenre
    book.language = nextLanguage
    book.readingLevel = nextReadingLevel
    book.priceMinor = nextPrice
    if (currency) book.currency = nextCurrency
    if (!book.listedAt) book.listedAt = new Date()

    let submitted = false
    if (asDraft) {
      book.listingStatus = 'draft'
      book.listingRejectionReason = undefined
    } else if ((wasLive || wasPending) && !changed) {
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
      { $set: { bookCount: await Book.countDocuments(publicListingsOf(profile._id)) } },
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

      /*
        And tell somebody, because a queue nobody is watching is a stop.

        Deliberately not awaited. The listing is saved and the audit entry is
        written; whether a mail provider is reachable this second is our
        problem and must not become a 500 on the author's submission. The
        notifier swallows everything and logs loudly.

        Inside `if (submitted)` so an author editing a blurb on a live listing
        -- which does not re-enter the queue -- does not mail everybody about
        a decision nobody has to make.
      */
      /*
        Once per entry into the queue, not once per edit inside it.

        A listing that was already pending has already been announced -- the
        reviewers know it is there, and whatever the author changed will be in
        front of them when they open it. Mailing every administrator again on
        every edit is how a notice that means "somebody is waiting" becomes a
        notice that means nothing.

        This is the same reasoning `listingAdmin` already applies to follower
        notifications with its `listing:<id>` dedupe key; the mail path simply
        did not have it.
      */
      if (!wasPending) {
        notifyBookSubmitted({ title: book.title, penName: profile.penName })
      }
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
      {
        $set: { isPublic: false, listingStatus: 'delisted' },
        // `listingRaisedPublic` goes with it: it records that an approval is
        // what made this book public, and that has stopped being true of it.
        $unset: { listedAt: 1, listingRaisedPublic: 1 },
      },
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

/**
 * Whether this reader is entitled to rate this book.
 *
 * Until now, nothing asked. `upsertReview` checked that the rating was a
 * number from one to five and that a book existed under the id, and then
 * accepted it -- from anybody, about anything, including a manuscript no
 * administrator had approved and a book the rater had never opened.
 *
 * That is survivable on a reading app and not on a shop. A listing's rating
 * is the first thing a buyer looks at, so an ungated rating endpoint is a way
 * to push a rival's book down the page, or one's own up it, and the cost
 * lands on an author's income. The gate belongs here rather than in the
 * browser: the endpoint is a single request away from anybody who opens a
 * console, so a rule drawn only on screen stops exactly the people who were
 * not the problem.
 *
 * Owning it means one of two things, because there are two ways to come by a
 * book. A paid listing can only be had by buying it, and the sale is the
 * record. A free one is taken from Explore, which copies the file into the
 * reader's own library with `sourceBookId` pointing back at the original --
 * and the original is what a review is filed against, so the copy is what
 * proves the reader has it.
 *
 * An author cannot rate their own book, which hardly needs saying until the
 * alternative is a five-star review on every listing from the person selling
 * it.
 */
async function mayReview(
  userId: string,
  book: { _id: Types.ObjectId; uploadedBy: Types.ObjectId; isPublic?: boolean },
): Promise<{ ok: true } | { ok: false; status: number; message: string }> {
  /*
    Nothing private is reviewable. A book that is not public is either an
    unapproved listing or somebody's own upload, and in both cases a rating on
    it is either meaningless or a way of confirming it exists.
  */
  if (!book.isPublic) {
    return { ok: false, status: 404, message: 'Book not found' }
  }

  if (String(book.uploadedBy) === userId) {
    return {
      ok: false,
      status: 409,
      message: 'You cannot review your own book.',
    }
  }

  const bought = await BookSale.exists({ book: book._id, buyer: userId })
  if (bought) return { ok: true }

  // The free half: a copy in their own library, taken from this original.
  const copied = await Book.exists({ uploadedBy: userId, sourceBookId: book._id })
  if (copied) return { ok: true }

  return {
    ok: false,
    status: 403,
    message: 'Only someone who has this book can review it.',
  }
}

export const listReviews = async (req: Request, res: Response) => {
  try {
    const bookId = param(req.params.bookId)

    /*
      Read the book first, and only answer for a public one.

      Reviews were listed for any id at all, so the endpoint confirmed that a
      private upload or an unapproved listing existed and told you what people
      had said about it. Reading reviews stays open to everybody -- a shop
      whose ratings only subscribers can see is not a shop -- but only for
      something actually on display.
    */
    const book = await Book.findById(bookId).select('ratingSum ratingCount isPublic').lean()
    if (!book?.isPublic) return res.status(404).json({ message: 'Book not found' })

    const reviews = await BookReview.find({ book: bookId, deletedAt: { $exists: false } })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean()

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

    const found = await Book.findById(bookId)
    if (!found) return res.status(404).json({ message: 'Book not found' })

    /*
      A rating belongs to the listing, not to the copy in somebody's library.

      A reader who buys a book gets their own row pointing back at the
      original, and their library shows them that row -- so a review left from
      there would land on the copy. Nobody would ever see it: the shop reads
      the listing's counters, and the copy is private to one person. Every
      buyer rating a book would push the number up on their own invisible
      document while the listing stayed at zero for ever.

      Resolved to the root here rather than asked of the caller, because the
      caller has no way to know which of the two ids it is holding.
    */
    const book = found.sourceBookId ? await Book.findById(found.sourceBookId) : found
    if (!book) return res.status(404).json({ message: 'Book not found' })

    const allowed = await mayReview(req.user.id, book)
    if (!allowed.ok) return res.status(allowed.status).json({ message: allowed.message })

    const user = await User.findById(req.user.id).select('username').lean()
    const existing = await BookReview.findOne({ book: book._id, user: req.user.id })

    if (existing) {
      const delta = rating - existing.rating
      existing.rating = rating
      existing.body = req.body?.body
      await existing.save()
      if (delta !== 0) await Book.updateOne({ _id: book._id }, { $inc: { ratingSum: delta } })
      return res.json(existing)
    }

    const review = await BookReview.create({
      book: book._id,
      user: req.user.id,
      reviewerName: user?.username ?? 'A reader',
      rating,
      body: req.body?.body,
    })
    await Book.updateOne({ _id: book._id }, { $inc: { ratingSum: rating, ratingCount: 1 } })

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
