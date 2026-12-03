import type { Request, Response } from 'express'
import { isValidObjectId, Types } from 'mongoose'

import AuthorProfile from '../models/authorProfile.js'
import Book, { onSaleFilter } from '../models/Books.js'
import BookSale from '../models/bookSale.js'
import User from '../models/User.js'
import { acceptingPayments } from '../models/billingSwitch.js'
import { audit } from '../services/audit.js'
import { startBookCheckout } from '../services/billing/checkout.js'

/**
 * The shop.
 *
 * Everything here reads `onSaleFilter`, and the first version of this file
 * read `approvedListingFilter` instead -- which sounds like the same thing and
 * is half of it. That filter asks only whether review passed, and its
 * grandfather arm matches every document that never was a listing: every
 * reader's private upload, and every copy handed to a buyer. The shop listed
 * all of them, by title and cover, to anybody signed in.
 *
 * The lesson is worth keeping beside the fix. A filter named after what it
 * permits reads like an authorization check, and this one answers a different
 * question from the one its name suggests.
 */

const PAGE_MAX = 50
const PAGE_DEFAULT = 20

/**
 * How far into the catalogue paging may reach.
 *
 * Not a product limit -- nobody pages to ten thousand -- but a bound on what
 * one request may ask the database to do. Deep paging with an unindexed sort
 * costs more the further it goes, and the cost is paid by everybody else.
 */
const SKIP_MAX = 10_000

/** Longest search text accepted. A pattern is matched against every title. */
const SEARCH_MAX = 100

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

/** The listing fields a shopper may see. An allowlist, not an omission list. */
const LISTING_FIELDS =
  'title coverImageUrl synopsis genre language readingLevel priceMinor currency ratingSum ratingCount authorProfile uploadedBy'

type ListingRow = {
  _id: Types.ObjectId
  title: string
  coverImageUrl?: string
  synopsis?: string
  genre?: string
  language?: string
  readingLevel?: string
  priceMinor?: number
  currency?: string
  ratingSum?: number
  ratingCount?: number
  authorProfile?: Types.ObjectId
  uploadedBy?: Types.ObjectId
}

/**
 * One listing, shaped for a shop front.
 *
 * `ratingAverage` is computed here rather than sent as a sum and a count for
 * a browser to divide. Two screens dividing the same pair is two chances to
 * round it differently, and a rating that disagrees with itself between the
 * grid and the book page reads as a bug in the shop.
 */
function shape(
  book: ListingRow,
  author: { _id: Types.ObjectId; penName: string; photoUrl?: string; bio?: string } | undefined,
  owned: boolean,
) {
  const count = book.ratingCount ?? 0
  return {
    _id: book._id,
    title: book.title,
    coverUrl: book.coverImageUrl,
    synopsis: book.synopsis,
    genre: book.genre,
    language: book.language,
    readingLevel: book.readingLevel,
    priceMinor: book.priceMinor,
    currency: book.currency,
    ratingAverage: count ? (book.ratingSum ?? 0) / count : null,
    ratingCount: count,
    author: author
      ? { _id: author._id, penName: author.penName, photoUrl: author.photoUrl, bio: author.bio }
      : null,
    owned,
  }
}

/**
 * A failure the caller is told about, and a cause only we see.
 *
 * The first version of this file returned `(error as Error).message` straight
 * to the client in all three handlers -- which `serverError` in the billing
 * controller exists to forbid, and its comment says why: a Mongoose cast
 * error names models and schema paths, and a driver error fingerprints the
 * stack. It also logged nothing, so the message reached whoever was probing
 * and nobody else.
 */
function shopError(res: Response, error: unknown): Response {
  console.error('[marketplace] request failed', error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

/** Books on sale, newest first within whatever was asked for. */
export const listMarketplaceBooks = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    /*
      `param` can hand back an array element, which is not necessarily a
      string -- `?q[0][$ne]=x` arrives as an object and `.trim()` on it throws.
      Coerced here so a malformed query is an empty search rather than a 500
      carrying a stack trace.
    */
    const q = String(param(req.query.q) ?? '').trim().slice(0, SEARCH_MAX)
    const genre = String(param(req.query.genre) ?? '').trim().slice(0, SEARCH_MAX)

    /*
      Both ends bounded, which `skip` was not.

      `limit` was capped and `skip` had only a floor, and the sort is on a
      field with no index -- so a blocking sort is bounded by `skip + limit`
      and nothing bounded `skip`. A single request with `skip=5000000` makes
      the database retain five million documents and fail, and a loop of them
      at the general rate limit is a cheap way for any signed-in account to
      make the shop stop working for everybody.
    */
    const skip = Math.min(SKIP_MAX, Math.max(0, Math.trunc(Number(req.query.skip) || 0)))
    const limit = Math.min(PAGE_MAX, Math.max(1, Math.trunc(Number(req.query.limit) || PAGE_DEFAULT)))

    const filter: Record<string, unknown> = { ...onSaleFilter }
    if (genre && genre !== 'all') filter.genre = genre
    if (q) {
      /*
        Escaped before it reaches a regular expression. An unescaped search box
        is a way to hand the database a pattern that scans the whole
        collection, and `.` alone would match every title there is.
      */
      const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      filter.title = { $regex: safe, $options: 'i' }
    }

    const [books, total] = await Promise.all([
      Book.find(filter).select(LISTING_FIELDS).sort({ listedAt: -1 }).skip(skip).limit(limit).lean(),
      Book.countDocuments(filter),
    ])

    const rows = books as unknown as ListingRow[]

    /*
      Authors and ownership in one round trip each, rather than per row. A
      shop front is the page most likely to be opened by everybody at once,
      and a query per book is how it stops loading on the day it matters.
    */
    const authorIds = rows
      .map((book) => book.authorProfile)
      .filter((id): id is Types.ObjectId => Boolean(id))

    const authors = await AuthorProfile.find({ _id: { $in: authorIds } })
      .select('penName photoUrl')
      .lean()
    const authorById = new Map(authors.map((author) => [String(author._id), author]))

    const sales = await BookSale.find({
      buyer: req.user.id,
      book: { $in: rows.map((book) => book._id) },
    })
      .select('book')
      .lean()
    const ownedIds = new Set(sales.map((sale) => String(sale.book)))

    return res.json({
      books: rows.map((book) =>
        shape(
          book,
          authorById.get(String(book.authorProfile)) as never,
          ownedIds.has(String(book._id)),
        ),
      ),
      total,
    })
  } catch (error) {
    return shopError(res, error)
  }
}

/** One listing, with enough about the author to decide to buy. */
export const getMarketplaceBook = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const bookId = param(req.params.bookId)
    if (!isValidObjectId(bookId)) return res.status(404).json({ message: 'Book not found' })

    const book = await Book.findOne({ _id: bookId, ...onSaleFilter })
      .select(LISTING_FIELDS)
      .lean()
    if (!book) return res.status(404).json({ message: 'Book not found' })

    const row = book as unknown as ListingRow

    const [author, owned] = await Promise.all([
      row.authorProfile
        ? AuthorProfile.findById(row.authorProfile).select('penName photoUrl bio').lean()
        : null,
      BookSale.exists({ book: row._id, buyer: req.user.id }),
    ])

    return res.json({
      ...shape(row, author as never, Boolean(owned)),
      reviewCount: row.ratingCount ?? 0,
    })
  } catch (error) {
    return shopError(res, error)
  }
}

/** Opens a checkout for one book. */
export const buyMarketplaceBook = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    /*
      The switch first, before anything costs anything. Stopping payments has
      to stop them everywhere, and a shop that kept selling while
      subscriptions were paused would be the obvious place for that to go
      unnoticed.
    */
    const switchState = await acceptingPayments()
    if (!switchState.on) {
      return res.status(503).json({
        message:
          switchState.message ||
          'Payments are paused at the moment. Nothing has been charged -- please try again shortly.',
        paused: true,
      })
    }

    const bookId = param(req.params.bookId)
    if (!isValidObjectId(bookId)) return res.status(404).json({ message: 'That book is not for sale' })

    const user = await User.findById(req.user.id).select('email username').lean()
    if (!user?.email) {
      return res.status(400).json({ message: 'Your account needs an email address first' })
    }

    const started = await startBookCheckout({
      bookId,
      buyer: req.user.id,
      customerEmail: user.email,
      customerName: user.username,
    })

    if (!started.ok) {
      return res.status(started.status).json({
        message: started.message,
        ...('owned' in started && started.owned ? { owned: true } : {}),
      })
    }

    /*
      Recorded even when an open session is handed back, so five taps leave
      five entries and one charge. The entries are the evidence when somebody
      is sure they were billed repeatedly.
    */
    await audit(req, {
      category: 'money',
      action: 'book.checkout.started',
      target: { type: 'book', id: bookId },
      metadata: { txRef: started.txRef, reused: started.reused },
    })

    return res.json({ link: started.link, txRef: started.txRef, reused: started.reused })
  } catch (error) {
    return shopError(res, error)
  }
}
