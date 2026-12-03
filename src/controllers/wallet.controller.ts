import type { Request, Response } from 'express'
import { Types } from 'mongoose'

import AuthorProfile from '../models/authorProfile.js'
import BookSale from '../models/bookSale.js'
import Withdrawal, { HOLDS_BALANCE, type WithdrawalStatus } from '../models/withdrawal.js'
import { audit } from '../services/audit.js'
import { mayWithdraw, walletFor } from '../services/authorWallet.js'

/**
 * An author's money: what they have earned, and asking for it.
 *
 * Nothing here moves money. A request is a row somebody has to act on, and
 * the action happens at a bank -- so the most this can do is record what was
 * asked for, refuse what cannot be honoured, and leave a trail of both.
 */

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

const shopError = (res: Response, error: unknown): Response => {
  console.error('[wallet] request failed', error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

/** The author's own profile, or a reason they have no wallet. */
async function requireAuthor(req: Request, res: Response) {
  const profile = await AuthorProfile.findOne({ user: req.user?.id }).select('_id status').lean()
  if (!profile) {
    res.status(404).json({ message: 'Create your author profile first' })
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
      Withdrawal.findOne({ author: req.user.id, status: { $in: ['requested', 'approved'] } })
        .select('amountMinor currency status requestedAt')
        .lean(),
      Withdrawal.find({ author: req.user.id })
        .sort({ requestedAt: -1 })
        .limit(10)
        .select('amountMinor currency status requestedAt decidedAt decisionNote payoutReference')
        .lean(),
    ])

    return res.json({
      ...wallet,
      /*
        Said out loud rather than left for the client to work out from the
        open request. "Why can I not withdraw?" has two different answers --
        not enough cleared, or one already in flight -- and a screen that
        cannot tell them apart says the wrong one.
      */
      hasOpenRequest: Boolean(open),
      openRequest: open ?? null,
      recent,
    })
  } catch (error) {
    return shopError(res, error)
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
          setting in July -- which is the whole reason these were frozen onto
          the sale in the first place.
        */
        .select('bookTitle priceMinor commissionBps commissionMinor authorEarningsMinor currency soldAt')
        .lean(),
      BookSale.countDocuments({ author: req.user.id }),
    ])

    return res.json({ sales, total })
  } catch (error) {
    return shopError(res, error)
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
      return res.status(400).json({ message: 'We need the bank, the account number and the name on it' })
    }
    /*
      Digits only, and a length a Nigerian account actually has. Not
      validation for its own sake: a transfer to a mistyped number is a
      transfer somebody else receives, and nothing in this system can get it
      back.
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
        currency: 'NGN',
        bankName,
        accountNumber,
        accountName,
        status: 'requested',
      })

      await audit(req, {
        category: 'money',
        action: 'withdrawal.requested',
        target: { type: 'withdrawal', id: String(withdrawal._id) },
        metadata: {
          amountMinor,
          currency: 'NGN',
          author: String(req.user.id),
          // The bank, never the account number. An audit entry is read by far
          // more people than need somebody's account details.
          bankName,
        },
      })

      return res.status(201).json(withdrawal)
    } catch (error) {
      /*
        The index refused a second open request. Two of them are two claims on
        one balance, and whichever is paid second is paid from money the first
        already took -- so this is the database saying no, not a race the
        controller lost.
      */
      if ((error as { code?: number })?.code === 11000) {
        return res.status(409).json({
          message: 'You already have a withdrawal waiting. It has to be settled before the next one.',
        })
      }
      throw error
    }
  } catch (error) {
    return shopError(res, error)
  }
}

/* ------------------------------------------------------------- the queue */

/** Withdrawals waiting on a person. */
export const adminListWithdrawals = async (req: Request, res: Response) => {
  try {
    const status = param(req.query.status) || 'requested'
    const valid: WithdrawalStatus[] = ['requested', 'approved', 'paid', 'rejected', 'failed']
    if (status !== 'all' && !valid.includes(status as WithdrawalStatus)) {
      return res.status(400).json({ message: 'Unknown status' })
    }

    const limit = Math.min(100, Math.max(1, Math.trunc(Number(req.query.limit) || 25)))
    const filter = status === 'all' ? {} : { status: status as WithdrawalStatus }

    const [rows, total] = await Promise.all([
      Withdrawal.find(filter)
        .sort({ requestedAt: 1 })
        .limit(limit)
        .populate('authorProfile', 'penName')
        .lean(),
      Withdrawal.countDocuments(filter),
    ])

    return res.json({ withdrawals: rows, total })
  } catch (error) {
    return shopError(res, error)
  }
}

/**
 * Decides one.
 *
 * `paid` is the only transition that means money left, and it carries the
 * bank's reference so the row can be matched to a statement later. Rejecting
 * requires a note, because an author cannot fix what they are not told.
 */
export const adminDecideWithdrawal = async (req: Request, res: Response) => {
  try {
    if (!req.user?.id) return res.status(401).json({ message: 'Unauthorized' })

    const decision = param(req.body?.decision)
    if (!['approved', 'paid', 'rejected', 'failed'].includes(decision)) {
      return res.status(400).json({ message: 'Unknown decision' })
    }

    const note = String(req.body?.note ?? '').trim() || undefined
    if ((decision === 'rejected' || decision === 'failed') && !note) {
      return res.status(400).json({ message: 'Say why, so the author can answer it' })
    }

    const payoutReference = String(req.body?.payoutReference ?? '').trim() || undefined
    if (decision === 'paid' && !payoutReference) {
      return res.status(400).json({ message: 'Record the transfer reference' })
    }

    const withdrawal = await Withdrawal.findById(param(req.params.withdrawalId))
    if (!withdrawal) return res.status(404).json({ message: 'No such withdrawal' })

    /*
      Only a request still in flight can be decided. A settled one is somebody
      else's decision already taken, and re-deciding it would either pay twice
      or quietly un-pay a transfer that has already left.
    */
    if (!['requested', 'approved'].includes(withdrawal.status)) {
      return res.status(409).json({
        message: `That withdrawal is already ${withdrawal.status}.`,
      })
    }
    if (withdrawal.status === 'approved' && decision === 'approved') {
      return res.status(409).json({ message: 'It is already approved.' })
    }

    withdrawal.status = decision as typeof withdrawal.status
    withdrawal.decidedAt = new Date()
    withdrawal.decidedBy = new Types.ObjectId(req.user.id)
    if (note) withdrawal.decisionNote = note
    if (payoutReference) withdrawal.payoutReference = payoutReference
    await withdrawal.save()

    await audit(req, {
      category: 'money',
      action: `withdrawal.${decision}`,
      target: { type: 'withdrawal', id: String(withdrawal._id) },
      metadata: {
        amountMinor: withdrawal.amountMinor,
        currency: withdrawal.currency,
        author: String(withdrawal.author),
        payoutReference,
        note,
      },
    })

    return res.json(withdrawal)
  } catch (error) {
    return shopError(res, error)
  }
}

/** Kept exported so the holds set has one home. */
export { HOLDS_BALANCE }
