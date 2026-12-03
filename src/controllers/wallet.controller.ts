import type { Request, Response } from 'express'
import { isValidObjectId, Types } from 'mongoose'

import AuthorProfile from '../models/authorProfile.js'
import BookSale from '../models/bookSale.js'
import Payment from '../models/payment.js'
import Withdrawal, { ALLOWED_NEXT, type WithdrawalStatus } from '../models/withdrawal.js'
import { audit } from '../services/audit.js'
import { mayWithdraw, stillCovered, walletFor } from '../services/authorWallet.js'

/**
 * An author's money: what they have earned, and asking for it.
 *
 * Nothing here moves money. A request is a row somebody has to act on, and
 * the action happens at a bank -- so the most this can do is record what was
 * asked for, refuse what cannot be honoured, and leave a trail of both.
 */

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

const walletError = (res: Response, error: unknown): Response => {
  console.error('[wallet] request failed', error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

/**
 * What an administrator sees in the queue. No account number.
 *
 * The number is needed once, at the moment of transfer, and is fetched then
 * through a route that records who looked -- the same shape the identity
 * documents use. A list carrying it hands every payout mandate ever made to
 * anybody who opens the screen.
 */
const QUEUE_FIELDS =
  'amountMinor currency status requestedAt decidedAt decidedBy decisionNote payoutReference bankName accountName author authorProfile'

/** What an author sees of their own request. */
const OWN_FIELDS = 'amountMinor currency status requestedAt decidedAt decisionNote payoutReference'

/**
 * The author's own profile, and whether they may still be paid.
 *
 * Verification is checked here, not merely fetched. The first version
 * selected `status` and never read it, so an author an administrator had just
 * rejected kept a working wallet and could file a claim against sales already
 * frozen -- the outbound half of a hole this repo had closed inbound, where
 * `startBookCheckout` refuses to sell for an unverified author.
 */
async function requireAuthor(req: Request, res: Response) {
  const profile = await AuthorProfile.findOne({ user: req.user?.id }).select('_id status').lean()
  if (!profile) {
    res.status(404).json({ message: 'Create your author profile first' })
    return null
  }
  if (profile.status !== 'verified') {
    res.status(403).json({
      message:
        'Your author profile is not verified, so earnings cannot be paid out. Write to us if you think that is wrong.',
    })
    return null
  }
  return profile
}

/** What they have earned, what is clearing, and what they can ask for. */
export const getWallet = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })
    const profile = await requireAuthor(req, res)
    if (!profile) return undefined

    const [wallet, open, recent] = await Promise.all([
      walletFor(req.user.id),
      Withdrawal.findOne({ author: req.user.id, openClaim: { $exists: true } })
        .select(OWN_FIELDS)
        .lean(),
      Withdrawal.find({ author: req.user.id })
        .sort({ requestedAt: -1 })
        .limit(10)
        .select(OWN_FIELDS)
        .lean(),
    ])

    return res.json({
      ...wallet,
      /*
        Said plainly rather than left to be inferred. "Why can I not
        withdraw?" has several different answers -- not enough cleared, one
        already open, a sale reversed -- and a screen that cannot tell them
        apart says the wrong one.
      */
      hasOpenRequest: Boolean(open),
      openRequest: open ?? null,
      recent,
    })
  } catch (error) {
    return walletError(res, error)
  }
}

/** The statement behind the figure: what sold, when, and what it earned. */
export const getEarnings = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })
    const profile = await requireAuthor(req, res)
    if (!profile) return undefined

    const skip = Math.min(5_000, Math.max(0, Math.trunc(Number(req.query.skip) || 0)))
    const limit = Math.min(50, Math.max(1, Math.trunc(Number(req.query.limit) || 20)))

    const [sales, total] = await Promise.all([
      BookSale.find({ author: req.user.id })
        .sort({ soldAt: -1 })
        .skip(skip)
        .limit(limit)
        /*
          The frozen figures, not today's rate. A statement that recomputed
          commission would change what March says every time somebody edits a
          setting in July, which is the whole reason these were frozen.
        */
        .select(
          'bookTitle priceMinor commissionBps commissionMinor authorEarningsMinor currency soldAt payment',
        )
        .lean(),
      BookSale.countDocuments({ author: req.user.id }),
    ])

    /*
      Which of these the wallet will not pay for.

      The statement listed every sale while the balance excluded some, with
      nothing on screen joining the two -- so "why does my statement say
      100,000 and my balance 60,000" had no answer anywhere.
    */
    const paymentIds = sales
      .map((sale) => sale.payment)
      .filter((id): id is Types.ObjectId => Boolean(id))
    const reversed = await Payment.find({ _id: { $in: paymentIds }, disputedAt: { $exists: true } })
      .select('_id')
      .lean()
    const disputed = new Set(reversed.map((row) => String(row._id)))

    return res.json({
      sales: sales.map(({ payment, ...sale }) => ({
        ...sale,
        reversed: payment ? disputed.has(String(payment)) : false,
      })),
      total,
    })
  } catch (error) {
    return walletError(res, error)
  }
}

/** Asks for money. Records the request; moves nothing. */
export const requestWithdrawal = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })
    const profile = await requireAuthor(req, res)
    if (!profile) return undefined

    const amountMinor = Number(req.body?.amountMinor)
    const bankName = String(req.body?.bankName ?? '').trim()
    const accountNumber = String(req.body?.accountNumber ?? '').trim()
    const accountName = String(req.body?.accountName ?? '').trim()

    if (!bankName || !accountNumber || !accountName) {
      return res
        .status(400)
        .json({ message: 'We need the bank, the account number and the name on it' })
    }
    /*
      Digits only, and a length a Nigerian account actually has. Not
      validation for its own sake: a transfer to a mistyped number is a
      transfer somebody else receives, and nothing here can get it back.
    */
    if (!/^\d{10}$/.test(accountNumber)) {
      return res.status(400).json({ message: 'An account number is ten digits' })
    }

    const allowed = await mayWithdraw(req.user.id, amountMinor)
    if (!allowed.ok) return res.status(allowed.status).json({ message: allowed.message })

    try {
      const withdrawal = await Withdrawal.create({
        author: new Types.ObjectId(req.user.id),
        authorProfile: profile._id,
        amountMinor,
        // The currency the sales are actually in, never assumed.
        currency: allowed.wallet.currency,
        bankName,
        accountNumber,
        accountName,
        status: 'requested',
        // The key the unique index uses. Removed when the request settles.
        openClaim: true,
      })

      await audit(req, {
        category: 'money',
        action: 'withdrawal.requested',
        target: { type: 'withdrawal', id: String(withdrawal._id) },
        metadata: {
          amountMinor,
          currency: allowed.wallet.currency,
          author: String(req.user.id),
          // The bank, never the account number. An audit entry is read by far
          // more people than need somebody's account details.
          bankName,
        },
      })

      return res.status(201).json({
        _id: withdrawal._id,
        amountMinor: withdrawal.amountMinor,
        currency: withdrawal.currency,
        status: withdrawal.status,
        requestedAt: withdrawal.requestedAt,
      })
    } catch (error) {
      if ((error as { code?: number })?.code === 11000) {
        return res.status(409).json({
          message: 'You already have a withdrawal open. It has to be settled before the next one.',
        })
      }
      throw error
    }
  } catch (error) {
    return walletError(res, error)
  }
}

/**
 * An author withdrawing their own request.
 *
 * Without it, a mistyped amount froze an author's whole balance until
 * somebody got round to the queue: they could not correct it and could not
 * file another. Only possible while nobody has acted on it.
 */
export const cancelWithdrawal = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const id = param(req.params.withdrawalId)
    if (!isValidObjectId(id)) return res.status(404).json({ message: 'No such withdrawal' })

    const cancelled = await Withdrawal.findOneAndUpdate(
      { _id: id, author: req.user.id, status: 'requested' },
      {
        $set: { status: 'rejected', decisionNote: 'Cancelled by the author' },
        $unset: { openClaim: '' },
      },
      { new: true },
    )

    if (!cancelled) {
      return res.status(409).json({
        message: 'That request is already being dealt with, so it cannot be cancelled here.',
      })
    }

    await audit(req, {
      category: 'money',
      action: 'withdrawal.cancelled',
      target: { type: 'withdrawal', id: String(cancelled._id) },
      metadata: { amountMinor: cancelled.amountMinor, currency: cancelled.currency },
    })

    return res.json({ message: 'Withdrawal cancelled' })
  } catch (error) {
    return walletError(res, error)
  }
}

/* ------------------------------------------------------------- the queue */

/** Withdrawals waiting on a person. No account numbers. */
export const adminListWithdrawals = async (req: Request, res: Response) => {
  try {
    const status = param(req.query.status) || 'requested'
    const valid: WithdrawalStatus[] = ['requested', 'approved', 'paid', 'rejected', 'failed']
    if (status !== 'all' && !valid.includes(status as WithdrawalStatus)) {
      return res.status(400).json({ message: 'Unknown status' })
    }

    const skip = Math.min(10_000, Math.max(0, Math.trunc(Number(req.query.skip) || 0)))
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(req.query.limit) || 25)))
    const filter = status === 'all' ? {} : { status: status as WithdrawalStatus }

    const [rows, total] = await Promise.all([
      Withdrawal.find(filter)
        .sort({ requestedAt: 1 })
        .skip(skip)
        .limit(limit)
        .select(QUEUE_FIELDS)
        .populate('authorProfile', 'penName status')
        .lean(),
      Withdrawal.countDocuments(filter),
    ])

    return res.json({ withdrawals: rows, total })
  } catch (error) {
    return walletError(res, error)
  }
}

/**
 * The bank mandate for one withdrawal, and a record that somebody looked.
 *
 * Separate from the queue on purpose. The number is needed once, by the
 * person about to make a transfer, and every reading of it is worth being
 * able to point at afterwards -- the same reasoning identity documents are
 * handled with. Strict, so a failure to record the access refuses the access
 * rather than quietly granting it.
 */
export const adminViewMandate = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const id = param(req.params.withdrawalId)
    if (!isValidObjectId(id)) return res.status(400).json({ message: 'That is not a withdrawal id' })

    const withdrawal = await Withdrawal.findById(id)
      .select('amountMinor currency status bankName accountNumber accountName author authorProfile')
      .populate('authorProfile', 'penName')
      .lean()
    if (!withdrawal) return res.status(404).json({ message: 'No such withdrawal' })

    try {
      await audit(
        req,
        {
          category: 'privileged',
          action: 'withdrawal.mandate.viewed',
          target: { type: 'withdrawal', id: String(withdrawal._id) },
          metadata: { amountMinor: withdrawal.amountMinor, bankName: withdrawal.bankName },
        },
        { strict: true },
      )
    } catch {
      return res.status(503).json({
        message: 'That could not be recorded, so it is not being shown. Try again shortly.',
      })
    }

    return res.json(withdrawal)
  } catch (error) {
    return walletError(res, error)
  }
}

/**
 * Decides one.
 *
 * Three things the first version got wrong, every one of them money:
 *
 * The transition was checked against nothing -- `requested` could become
 * `paid` with no approval, and `approved` could become `rejected`, releasing
 * a hold on money somebody may already have transferred by hand.
 * `ALLOWED_NEXT` is now the only answer to what may follow what.
 *
 * The balance was never re-checked. The clearing window exists to catch a
 * reversal and only had to be survived up to the moment of the REQUEST, so a
 * chargeback landing between the request and the transfer was invisible to
 * the person making the transfer.
 *
 * And the write was a read-modify-write, so two administrators working the
 * same row both passed the check and both acted on it.
 */
export const adminDecideWithdrawal = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const id = param(req.params.withdrawalId)
    if (!isValidObjectId(id)) return res.status(400).json({ message: 'That is not a withdrawal id' })

    const decision = param(req.body?.decision) as WithdrawalStatus
    if (!['approved', 'paid', 'rejected', 'failed'].includes(decision)) {
      return res.status(400).json({ message: 'Unknown decision' })
    }

    const note = String(req.body?.note ?? '').trim() || undefined
    if (decision !== 'approved' && decision !== 'paid' && !note) {
      return res.status(400).json({ message: 'Say why, so the author can answer it' })
    }

    const payoutReference = String(req.body?.payoutReference ?? '').trim() || undefined
    if (decision === 'paid' && !payoutReference) {
      return res.status(400).json({ message: 'Record the transfer reference' })
    }

    const withdrawal = await Withdrawal.findById(id)
    if (!withdrawal) return res.status(404).json({ message: 'No such withdrawal' })

    /*
      Nobody decides their own payout.

      An administrator may also be an author. Without this, one person could
      file a request and approve and pay it in the next breath. The amount is
      still bounded by what they earned, so it is not free money -- it is the
      removal of the second pair of eyes that is the entire control here.
    */
    if (String(withdrawal.author) === req.user.id) {
      return res.status(403).json({
        message: 'You cannot decide your own withdrawal. Ask another administrator.',
      })
    }

    const next = ALLOWED_NEXT[withdrawal.status] ?? []
    if (!next.includes(decision)) {
      return res
        .status(409)
        .json({ message: `A ${withdrawal.status} withdrawal cannot become ${decision}.` })
    }

    /*
      Still covered, asked again now rather than trusted from request time.
      Only for the decisions that release money; refusing one never needs it.
    */
    if (decision === 'approved' || decision === 'paid') {
      const covered = await stillCovered(
        String(withdrawal.author),
        withdrawal.amountMinor,
        withdrawal._id as Types.ObjectId,
      )
      if (!covered.ok) return res.status(409).json({ message: covered.message })
    }

    /*
      The status it was read at is a precondition of the write, so two
      administrators acting on one row cannot both succeed. Whoever arrives
      second matches nothing and is told so.
    */
    const settles = decision === 'paid' || decision === 'rejected'
    const updated = await Withdrawal.findOneAndUpdate(
      { _id: withdrawal._id, status: withdrawal.status },
      {
        $set: {
          status: decision,
          decidedAt: new Date(),
          decidedBy: new Types.ObjectId(req.user.id),
          ...(note ? { decisionNote: note } : {}),
          ...(payoutReference ? { payoutReference } : {}),
        },
        // The open claim goes only when nothing is left to do. `failed` keeps
        // it, because a failed transfer may still have left the bank.
        ...(settles ? { $unset: { openClaim: '' } } : {}),
      },
      { new: true },
    )

    if (!updated) {
      return res.status(409).json({
        message: 'Somebody else decided that while this was open. Reload the queue.',
      })
    }

    /*
      Strict for the one that means money left.

      `paid` is the only record anywhere that a transfer happened -- nothing
      else in this system observes the bank. An entry that failed silently
      would leave a payout nobody can account for, which is the case the
      strict option exists for.
    */
    await audit(
      req,
      {
        category: 'money',
        action: `withdrawal.${decision}`,
        target: { type: 'withdrawal', id: String(updated._id) },
        metadata: {
          amountMinor: updated.amountMinor,
          currency: updated.currency,
          author: String(updated.author),
          payoutReference,
          note,
        },
      },
      decision === 'paid' ? { strict: true } : undefined,
    )

    return res.json({
      _id: updated._id,
      amountMinor: updated.amountMinor,
      currency: updated.currency,
      status: updated.status,
      decidedAt: updated.decidedAt,
      decisionNote: updated.decisionNote,
      payoutReference: updated.payoutReference,
    })
  } catch (error) {
    return walletError(res, error)
  }
}
