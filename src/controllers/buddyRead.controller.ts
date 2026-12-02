import type { Request, Response } from 'express'
import { Types } from 'mongoose'

import Book, { freeToAddFilter } from '../models/Books.js'
import Buddy from '../models/buddy.js'
import BuddyRead from '../models/buddyRead.js'
import { announceBuddyProgress, applyBuddyReadProgress } from '../services/sharedProgress.js'
import { copyForReader, myCopyOf, shareableRootOf } from '../services/bookSharing.js'
import User from '../models/User.js'
import { notify } from '../services/notification.service.js'

const errMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error')
const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

/**
 * The pair, if the caller is in it.
 *
 * Returns null for both "no such pair" and "not yours", and every caller turns
 * that into the same 404. A 403 here would confirm that a given buddy space
 * exists, which is not something a stranger should be able to learn.
 */
async function myBuddy(buddyId: string, userId: string) {
  if (!Types.ObjectId.isValid(buddyId)) return null
  return Buddy.findOne({ _id: buddyId, users: userId, status: 'active' })
}

/** The other half of a pair. */
function partnerOf(users: unknown[], meId: string): string | undefined {
  return users.map(String).find((id) => id !== meId)
}

/* ------------------------------------------------------------------- reads */

export const listReads = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const buddy = await myBuddy(param(req.params.buddyId), req.user.id)
    if (!buddy) return res.status(404).json({ message: 'That buddy space could not be found' })

    const reads = await BuddyRead.find({ buddy: buddy._id })
      .sort({ startedAt: -1 })
      /*
        The field names the Book model actually has.

        This asked for `coverImage` and `pageCount`, which are spelled
        `coverImageUrl` and `pages`. A select naming fields that do not exist
        is not an error in Mongoose -- it simply returns none of them -- so the
        cover had never once been sent, and the card had nothing to draw.
      */
      .populate('book', 'title coverImageUrl pages isPublic sourceBookId uploadedBy')
      .lean()

    /*
      Which row this particular reader can open.

      Never the id on the read itself unless they happen to be the one who
      chose it: a book belongs to one reader, so the partner needs their own
      copy, and telling them to open somebody else's would 404.
    */
    const shaped = await Promise.all(
      reads.map(async (read) => {
        const bookId = (read.book as { _id?: unknown })?._id ?? read.book
        const [mine, shareable] = await Promise.all([
          myCopyOf(req.user!.id, String(bookId)),
          shareableRootOf(String(bookId)),
        ])

        return {
          ...read,
          /** The id to open. Absent when this reader has no copy. */
          myBookId: mine ? String(mine._id) : null,
          /*
            Which reader to send them to, worked out here rather than shipping
            the file URL. The partner may not be entitled to the chooser's
            file at all, and a URL on the wire is a URL whoever holds it can
            fetch -- so only the shape of their *own* copy is reported.
          */
          myBookFormat: mine
            ? String(mine.fileUrl).toLowerCase().endsWith('.pdf')
              ? 'pdf'
              : 'epub'
            : null,
          /** Whether one can be added, which only a public original allows. */
          canAddToLibrary: !mine && Boolean(shareable),
        }
      }),
    )

    return res.json(shaped)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/**
 * Start reading something together.
 *
 * One live read at a time per pair. Two books in flight turns a shared goal
 * into two private ones, and the progress bar stops meaning anything -- so an
 * existing active read has to be finished or set aside first, and the caller is
 * told which it is rather than being given a bare refusal.
 */
export const startRead = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const buddy = await myBuddy(param(req.params.buddyId), req.user.id)
    if (!buddy) return res.status(404).json({ message: 'That buddy space could not be found' })

    const bookId = String(req.body?.book ?? '')
    if (!Types.ObjectId.isValid(bookId)) {
      return res.status(400).json({ message: 'Choose a book to read together' })
    }

    /*
      The caller's own book, or one anybody may read.

      Unscoped before, so any book id at all could be named -- including a
      private upload belonging to a stranger, whose title then appeared in a
      space they had nothing to do with.
    */
    const book = await Book.findOne({
      _id: bookId,
      // Their own, or one the pair could each be given a copy of. A book on
      // sale is neither, and naming it here would start a read whose partner
      // can never be handed the file.
      $or: [{ uploadedBy: req.user.id }, freeToAddFilter],
    })
      .select('title pages isPublic sourceBookId uploadedBy')
      .lean()
    if (!book) return res.status(404).json({ message: 'That book could not be found' })

    const existing = await BuddyRead.findOne({ buddy: buddy._id, status: 'active' }).lean()
    if (existing) {
      return res.status(409).json({
        message: `You are already reading ${existing.bookTitle} together. Finish or set that aside first.`,
        currentRead: existing,
      })
    }

    const targetPage = Number(req.body?.targetPage)
    const targetDate = req.body?.targetDate ? new Date(req.body.targetDate) : undefined

    if (targetDate && Number.isNaN(targetDate.getTime())) {
      return res.status(400).json({ message: 'That target date could not be read' })
    }

    const read = await BuddyRead.create({
      buddy: buddy._id,
      book: bookId,
      bookTitle: book.title,
      targetPage: Number.isFinite(targetPage) && targetPage > 0 ? Math.round(targetPage) : undefined,
      targetDate,
      // Both sides start at zero, so the space has something to draw from the
      // moment it is created rather than after the first update.
      progress: buddy.users.map((user) => ({ user, page: 0, updatedAt: new Date() })),
      createdBy: req.user.id,
    })

    buddy.currentRead = read._id as Types.ObjectId
    await buddy.save()

    const me = await User.findById(req.user.id).select('username').lean()
    const partner = partnerOf(buddy.users, req.user.id)

    /*
      Give the partner the book, where that is ours to give.

      Agreeing to read something together is useless if only one of you can
      open it. A public original is copied into their library the same way
      adding from Explore does; a private upload is not, because agreeing to
      read a book together is not the owner publishing it. They are told which
      of the two happened rather than left with a title and no book.

      Best effort on purpose: the read is already created and the pair should
      not lose it because a copy could not be made.
    */
    let sharedWithPartner = false
    if (partner) {
      try {
        const handed = await copyForReader(partner, bookId)
        sharedWithPartner = handed.ok
      } catch (error) {
        console.error('[buddies] could not give the partner a copy', error)
      }
    }

    if (partner) {
      await notify({
        user: partner,
        type: 'BUDDY_READ_STARTED',
        category: 'buddies',
        title: 'A new book to read together',
        message: sharedWithPartner
          ? `${me?.username ?? 'Your buddy'} started ${book.title}. It is in your library -- set your pace and get going.`
          : `${me?.username ?? 'Your buddy'} started ${book.title}. Add your own copy to read along.`,
        actionRoute: '/buddies',
        actionId: String(buddy._id),
        dedupeKey: `buddy-read:${read._id}`,
      })
    }

    return res.status(201).json(read)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/**
 * Record how far the caller has got.
 *
 * Only ever the caller's own entry: a buddy updating their partner's progress
 * would make the number meaningless, however well meant.
 */
export const updateProgress = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const buddy = await myBuddy(param(req.params.buddyId), req.user.id)
    if (!buddy) return res.status(404).json({ message: 'That buddy space could not be found' })

    const read = await BuddyRead.findOne({
      _id: param(req.params.readId),
      buddy: buddy._id,
      status: 'active',
    })
    if (!read) return res.status(404).json({ message: 'That shared read could not be found' })

    const page = Number(req.body?.page)
    if (!Number.isFinite(page) || page < 0) {
      return res.status(400).json({ message: 'That page number could not be read' })
    }

    // Shared with the automatic path, so a page recorded by reading and a page
    // typed in here cannot disagree about when somebody finished. Progress
    // arrives on its own now; this endpoint stays for a paper copy, or a book
    // somebody is reading outside the app.
    const outcome = applyBuddyReadProgress(read, req.user.id, page)
    await read.save()

    // The same announcement the automatic path makes, so a finish reads the
    // same however the page got there.
    await announceBuddyProgress(read, buddy, req.user.id, outcome)

    return res.json(read)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/** Set a read aside without pretending it was finished. */
export const abandonRead = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const buddy = await myBuddy(param(req.params.buddyId), req.user.id)
    if (!buddy) return res.status(404).json({ message: 'That buddy space could not be found' })

    const read = await BuddyRead.findOneAndUpdate(
      { _id: param(req.params.readId), buddy: buddy._id, status: 'active' },
      { $set: { status: 'abandoned' } },
      { new: true },
    )
    if (!read) return res.status(404).json({ message: 'That shared read could not be found' })

    if (String(buddy.currentRead) === String(read._id)) {
      buddy.currentRead = undefined
      await buddy.save()
    }

    return res.json({ message: 'Set aside', read })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/** Change the goal after the fact -- a date slips, a target was optimistic. */
export const updateReadGoal = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const buddy = await myBuddy(param(req.params.buddyId), req.user.id)
    if (!buddy) return res.status(404).json({ message: 'That buddy space could not be found' })

    const update: Record<string, unknown> = {}

    if (req.body?.targetPage !== undefined) {
      const targetPage = Number(req.body.targetPage)
      if (!Number.isFinite(targetPage) || targetPage < 1) {
        return res.status(400).json({ message: 'That target could not be read' })
      }
      update.targetPage = Math.round(targetPage)
    }

    if (req.body?.targetDate !== undefined) {
      const targetDate = new Date(req.body.targetDate)
      if (Number.isNaN(targetDate.getTime())) {
        return res.status(400).json({ message: 'That target date could not be read' })
      }
      update.targetDate = targetDate
    }

    const read = await BuddyRead.findOneAndUpdate(
      { _id: param(req.params.readId), buddy: buddy._id, status: 'active' },
      { $set: update },
      { new: true },
    )
    if (!read) return res.status(404).json({ message: 'That shared read could not be found' })

    return res.json(read)
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}

/**
 * Puts the shared book in the caller's own library.
 *
 * The way back from every case where the copy did not happen on its own: the
 * partner joined before this existed, the owner made the book public after the
 * read had already started, or the copy failed and nobody noticed. Safe to call
 * repeatedly -- an existing copy is returned rather than refused, because the
 * button that calls this is one a confused reader will press twice.
 */
export const addReadBookToLibrary = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const buddy = await myBuddy(param(req.params.buddyId), req.user.id)
    if (!buddy) return res.status(404).json({ message: 'That buddy space could not be found' })

    const read = await BuddyRead.findOne({
      _id: param(req.params.readId),
      buddy: buddy._id,
    }).lean()
    if (!read) return res.status(404).json({ message: 'That shared read could not be found' })

    const handed = await copyForReader(req.user.id, String(read.book))

    if (!handed.ok) {
      if (handed.reason === 'not-found') {
        return res.status(404).json({ message: 'That book could not be found' })
      }

      if (handed.reason === 'for-sale') {
        return res.status(409).json({
          message:
            'This book is for sale, so a copy cannot be handed over. It has to be bought.',
        })
      }

      /*
        Said plainly, and without blaming the reader.

        A private upload is the owner's document. We will not copy it, and the
        reader cannot do anything about that from here -- so the message points
        at the only thing that would work.
      */
      return res.status(409).json({
        message:
          'This is your buddy’s own copy, so it cannot be shared. Add the book to your library to read along.',
      })
    }

    return res.status(handed.created ? 201 : 200).json({
      message: handed.created ? 'Added to your library' : 'Already in your library',
      book: handed.book,
      myBookId: String(handed.book._id),
    })
  } catch (error) {
    return res.status(500).json({ message: errMessage(error) })
  }
}
