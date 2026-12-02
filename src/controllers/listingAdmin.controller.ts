import type { Request, Response } from 'express'
import { Types } from 'mongoose'

import AuthorFollow from '../models/authorFollow.js'
import AuthorProfile from '../models/authorProfile.js'
import Book, { type BookListingStatus } from '../models/Books.js'
import CommissionSetting, {
  COMMISSION_SETTING_KEY,
  currentCommissionBps,
  MAX_COMMISSION_BPS,
  splitPrice,
} from '../models/commissionSetting.js'
import { audit } from '../services/audit.js'
import { notify, notifyMany } from '../services/notification.service.js'

/**
 * The administrator's side of selling books: what may go on sale, and what
 * ReadHub keeps when it does.
 *
 * Two things are deliberately kept apart from each other here.
 *
 * Deciding a listing never touches the book. Approving sets a flag that lets
 * readers see it; rejecting sets a flag that stops them, and says why. Neither
 * removes a file, and neither reaches into the library of anybody who already
 * has a copy -- a decision about the shop is not a decision about what people
 * already own.
 *
 * And changing the commission rate never restates a sale. The rate is frozen
 * onto each sale when it happens (see `bookSale`), so what is edited here only
 * governs what has not been sold yet. That is the entire reason the field
 * exists on the sale rather than being read back from this row.
 */

function serverError(res: Response, where: string, error: unknown) {
  // Same reasoning as billing: the real error goes to the log, where it helps
  // somebody who already has the server, and not to a possibly hijacked
  // admin session where a schema path is worth something to an attacker.
  console.error(`[listings:admin] ${where}`, error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

/* ------------------------------------------------------------ the queue */

/**
 * Listings waiting on a human, oldest first.
 *
 * Oldest first because the queue is a promise to authors: newest-first turns a
 * backlog into a set of listings nobody ever reaches, and the author who has
 * waited longest is the one most owed a decision.
 *
 * Drafts are never listed. A draft is something the author has not asked
 * anybody to look at, and putting it in front of an administrator would mean
 * reading an unfinished listing over its author's shoulder.
 */
export const adminListBookListings = async (req: Request, res: Response) => {
  try {
    const requested = param(req.query.status) || 'pending'
    const reviewable: BookListingStatus[] = ['pending', 'approved', 'rejected', 'delisted']
    const status =
      requested === 'all' || (reviewable as string[]).includes(requested)
        ? (requested as BookListingStatus | 'all')
        : 'pending'

    const page = Math.max(1, Number(param(req.query.page)) || 1)
    const limit = Math.min(50, Math.max(1, Number(param(req.query.limit)) || 20))

    const filter: Record<string, unknown> =
      status === 'all'
        ? { listingStatus: { $in: reviewable } }
        : { listingStatus: status }

    const [rows, total, rateBps] = await Promise.all([
      Book.find(filter)
        // Pending reads oldest-first as a work queue; a decided list reads
        // newest-first, because there it is a history.
        .sort(status === 'pending' ? { listingSubmittedAt: 1 } : { listingReviewedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate('authorProfile', 'penName status')
        .lean(),
      Book.countDocuments(filter),
      currentCommissionBps(),
    ])

    return res.json({
      rows: rows.map((book) => ({
        _id: book._id,
        title: book.title,
        coverImageUrl: book.coverImageUrl,
        synopsis: book.synopsis,
        genre: book.genre,
        language: book.language,
        readingLevel: book.readingLevel,
        pages: book.pages,
        priceMinor: book.priceMinor ?? 0,
        currency: book.currency ?? 'NGN',
        // The split the reviewer is actually approving, at today's rate. A
        // price alone does not tell them what the author will be paid.
        split: splitPrice(book.priceMinor ?? 0, rateBps),
        listingStatus: book.listingStatus,
        listingSubmittedAt: book.listingSubmittedAt,
        listingReviewedAt: book.listingReviewedAt,
        listingRejectionReason: book.listingRejectionReason,
        author: book.authorProfile,
      })),
      page,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      commissionBps: rateBps,
    })
  } catch (error) {
    return serverError(res, 'listing queue failed', error)
  }
}

/**
 * Approve or reject one listing.
 *
 * Approval is the only thing in the system that puts a listed book in front of
 * readers, which is why it is also the moment the author's followers hear
 * about it. Announcing at submission would have advertised a book that might
 * never be approved, to people who could not open it either way.
 *
 * A rejection must carry a reason. An author told only "no" has nothing to
 * act on, and will resubmit the same listing.
 */
export const adminDecideBookListing = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const bookId = param(req.params.bookId)
    if (!Types.ObjectId.isValid(bookId)) {
      return res.status(400).json({ message: 'No such listing' })
    }

    const approve = req.body?.approve === true
    const reason = param(req.body?.reason).trim()

    if (!approve && reason.length < 4) {
      return res.status(400).json({ message: 'Say why, so the author can put it right' })
    }

    const book = await Book.findById(bookId)
    if (!book) return res.status(404).json({ message: 'No such listing' })
    if (!book.authorProfile) {
      return res.status(400).json({ message: 'That book is not an author listing' })
    }
    if (book.listingStatus !== 'pending') {
      // Not an error worth hiding: two administrators opening the same queue
      // is routine, and the second deserves to be told rather than to
      // silently overwrite the first one's decision.
      return res.status(409).json({ message: 'That listing has already been decided' })
    }

    book.listingStatus = approve ? 'approved' : 'rejected'
    book.listingReviewedAt = new Date()
    book.listingReviewedBy = new Types.ObjectId(req.user.id)
    book.listingRejectionReason = approve ? undefined : reason
    if (approve) {
      // The one place `isPublic` is raised for a listing. Rejection leaves it
      // alone rather than lowering it: a book the author had already shared
      // as a reader stays shared, since that was never what was refused.
      book.isPublic = true
      if (!book.listedAt) book.listedAt = new Date()
    }
    await book.save()

    const profile = await AuthorProfile.findById(book.authorProfile).lean()

    await audit(req, {
      category: 'privileged',
      action: approve ? 'book.listing.approved' : 'book.listing.rejected',
      target: { type: 'book', id: book._id, label: book.title },
      metadata: {
        author: profile?.penName,
        priceMinor: book.priceMinor ?? 0,
        currency: book.currency ?? 'NGN',
        // The rate the author was quoted when this was approved. It binds
        // nothing on its own -- each sale freezes its own -- but it records
        // what the terms looked like at the moment somebody said yes.
        commissionBps: await currentCommissionBps(),
        ...(approve ? {} : { reason }),
      },
    })

    /*
      Telling people is a consequence, not a precondition. Both sends are
      allowed to fail without failing the decision, which has been made and
      recorded by this point.
    */
    if (profile) {
      await notify({
        user: String(profile.user),
        type: 'SYSTEM_ALERT',
        category: 'system',
        priority: approve ? 'normal' : 'high',
        title: approve ? 'Your book is live' : 'Your listing needs changes',
        message: approve
          ? `${book.title} is now on ReadHub.`
          : `${book.title}: ${reason}`,
        actionRoute: 'author-space',
      })

      if (approve) {
        const followers = await AuthorFollow.find({ author: profile._id }).select('user').lean()
        await notifyMany(
          followers.map((f) => f.user),
          {
            type: 'AUTHOR_UPDATE',
            category: 'books',
            title: `${profile.penName} published a book`,
            message: book.title,
            actionRoute: 'author',
            actionId: String(profile._id),
            // Unchanged from the submission-time key, so an author who
            // resubmits and is approved twice does not notify everybody twice.
            dedupeKey: `listing:${book._id}`,
          },
        )
      }
    }

    return res.json({ _id: book._id, listingStatus: book.listingStatus })
  } catch (error) {
    return serverError(res, 'listing decision failed', error)
  }
}

/**
 * Takes an approved listing back off sale.
 *
 * For the cases a reviewer only learns about afterwards -- the rights are
 * disputed, the file is not the book. It withdraws the offer and does nothing
 * else: the book, the file and every copy already in somebody's library are
 * left exactly as they are. Nobody loses a book they obtained because of a
 * decision taken about the shop.
 */
export const adminDelistBook = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const bookId = param(req.params.bookId)
    if (!Types.ObjectId.isValid(bookId)) {
      return res.status(400).json({ message: 'No such listing' })
    }

    const reason = param(req.body?.reason).trim()
    if (reason.length < 4) {
      return res.status(400).json({ message: 'Say why: the author is told, and so is the log' })
    }

    const book = await Book.findById(bookId)
    if (!book) return res.status(404).json({ message: 'No such listing' })
    if (!book.authorProfile) {
      return res.status(400).json({ message: 'That book is not an author listing' })
    }

    book.listingStatus = 'delisted'
    book.listingRejectionReason = reason
    book.listingReviewedAt = new Date()
    book.listingReviewedBy = new Types.ObjectId(req.user.id)
    book.isPublic = false
    await book.save()

    const profile = await AuthorProfile.findById(book.authorProfile).lean()

    await audit(req, {
      category: 'privileged',
      action: 'book.listing.delisted',
      target: { type: 'book', id: book._id, label: book.title },
      metadata: { author: profile?.penName, reason },
    })

    if (profile) {
      await notify({
        user: String(profile.user),
        type: 'SYSTEM_ALERT',
        category: 'system',
        priority: 'high',
        title: 'Your book has been taken off sale',
        message: `${book.title}: ${reason}`,
        actionRoute: 'author-space',
      })
    }

    return res.json({ _id: book._id, listingStatus: book.listingStatus })
  } catch (error) {
    return serverError(res, 'delist failed', error)
  }
}

/* -------------------------------------------------------- commission rate */

/**
 * The rate in force, with a worked example.
 *
 * The example is there because basis points are not a unit anybody thinks in.
 * An administrator about to change 750 to 1500 should see what that does to a
 * real price before they press save, computed by the same function the
 * purchase path will use rather than by the screen.
 */
export const adminGetCommission = async (_req: Request, res: Response) => {
  try {
    const row = await CommissionSetting.findOne({ key: COMMISSION_SETTING_KEY })
      .populate('changedBy', 'username email')
      .lean()

    const rateBps = row?.rateBps ?? 0

    return res.json({
      rateBps,
      note: row?.note,
      changedAt: row?.changedAt,
      changedBy: row?.changedBy,
      /*
        Never set: there is no rate until somebody chooses one, and zero is
        what is deducted in the meantime. The screen says so rather than
        showing a confident 0% that looks like a decision.
      */
      everSet: Boolean(row),
      // ₦1,000.00, in kobo. A round number so the arithmetic is checkable.
      example: splitPrice(100_000, rateBps),
    })
  } catch (error) {
    return serverError(res, 'commission read failed', error)
  }
}

/**
 * Sets the commission rate.
 *
 * Forward-looking, always. Every sale already made carries the rate it was
 * made under, so this cannot and must not change what an author has already
 * earned -- an earnings figure that moves after the fact is one no author can
 * ever trust again.
 *
 * Audited under `money` with the old value as well as the new one. "It went up
 * in July" is the answer to the question this setting generates, and a log
 * that records only the new figure cannot give it.
 */
export const adminSetCommission = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const raw = req.body?.rateBps
    const rateBps = Number(raw)

    if (raw === undefined || raw === null || raw === '' || !Number.isInteger(rateBps)) {
      // Basis points on purpose: a percentage would arrive as 7.5 and be
      // rounded into something nobody chose.
      return res.status(400).json({ message: 'A rate is whole basis points. 750 is 7.5%.' })
    }
    if (rateBps < 0 || rateBps > MAX_COMMISSION_BPS) {
      return res
        .status(400)
        .json({ message: `A rate is between 0 and ${MAX_COMMISSION_BPS} basis points` })
    }

    const note = String(req.body?.note ?? '').trim().slice(0, 300) || undefined

    const previous = await currentCommissionBps()

    const row = await CommissionSetting.findOneAndUpdate(
      { key: COMMISSION_SETTING_KEY },
      {
        $set: {
          rateBps,
          note,
          changedBy: new Types.ObjectId(req.user.id),
          changedAt: new Date(),
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    )

    await audit(req, {
      category: 'money',
      action: 'commission.rate.changed',
      target: { type: 'commission', id: COMMISSION_SETTING_KEY, label: 'Book commission' },
      metadata: { from: previous, to: rateBps, note },
    })

    console.warn('[listings] commission rate changed', { from: previous, to: rateBps })

    return res.json({
      rateBps: row.rateBps,
      note: row.note,
      changedAt: row.changedAt,
      example: splitPrice(100_000, row.rateBps),
    })
  } catch (error) {
    return serverError(res, 'commission write failed', error)
  }
}
