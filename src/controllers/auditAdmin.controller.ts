import type { Request, Response } from 'express'
import { Types } from 'mongoose'

import AuditLog, { type AuditCategory } from '../models/auditLog.js'
import { AUDIT_ACTIONS } from '../services/audit.js'

/**
 * Reading the trail.
 *
 * Read-only on purpose: there is no update and no delete here, and there will
 * not be one. The whole value of this collection rests on an administrator not
 * being able to tidy it, and an endpoint added later "just for cleaning up
 * test rows" is how that value disappears. Rows leave by expiring or not at
 * all.
 *
 * Reading is itself worth recording -- somebody going through the log is a
 * fact of interest after an incident -- but it is not recorded here, because
 * every page of every filter would write an entry and the trail would quickly
 * be mostly people looking at the trail.
 */

function serverError(res: Response, where: string, error: unknown) {
  console.error(`[audit:admin] ${where}`, error)
  return res.status(500).json({ message: 'Something went wrong. Please try again.' })
}

const param = (value: unknown): string => (Array.isArray(value) ? value[0] : String(value ?? ''))

const CATEGORIES: AuditCategory[] = ['privileged', 'money', 'security', 'activity']

/** Capped so one request cannot ask for the whole collection. */
const MAX_LIMIT = 100

export const listAuditLog = async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, Number(param(req.query.page)) || 1)
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(param(req.query.limit)) || 25))

    const filter: Record<string, unknown> = {}

    const category = param(req.query.category)
    if (category && category !== 'all') {
      if (!CATEGORIES.includes(category as AuditCategory)) {
        return res.status(400).json({ message: 'Unknown category' })
      }
      filter.category = category
    }

    const action = param(req.query.action)
    if (action && action !== 'all') filter.action = action

    const outcome = param(req.query.outcome)
    if (outcome === 'success' || outcome === 'failure') filter.outcome = outcome

    const actor = param(req.query.actor)
    if (actor) {
      if (!Types.ObjectId.isValid(actor)) {
        return res.status(400).json({ message: 'That is not an account id' })
      }
      filter.actor = new Types.ObjectId(actor)
    }

    // "What has happened to this plan / community / member?"
    const targetId = param(req.query.targetId)
    if (targetId) filter.targetId = targetId

    /*
      A date range, inclusive of the day given.

      `to` is pushed to the end of its day: somebody asking for "the 3rd" means
      the whole of the 3rd, and a naive comparison would return nothing from a
      day they could see entries for.
    */
    const from = param(req.query.from)
    const to = param(req.query.to)
    if (from || to) {
      const range: Record<string, Date> = {}
      if (from) {
        const d = new Date(from)
        if (Number.isNaN(d.getTime())) {
          return res.status(400).json({ message: 'That start date could not be read' })
        }
        range.$gte = d
      }
      if (to) {
        const d = new Date(to)
        if (Number.isNaN(d.getTime())) {
          return res.status(400).json({ message: 'That end date could not be read' })
        }
        d.setHours(23, 59, 59, 999)
        range.$lte = d
      }
      filter.createdAt = range
    }

    /*
      Free text across the snapshotted names.

      Escaped before it becomes a regex: an administrator typing a bracket
      should get no results, not a 500, and an unescaped `(` from a query
      string is a denial of service waiting to be typed.
    */
    const search = param(req.query.search).trim()
    if (search) {
      const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const rx = new RegExp(safe, 'i')
      filter.$or = [{ actorName: rx }, { targetLabel: rx }, { action: rx }]
    }

    const [rows, total] = await Promise.all([
      AuditLog.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      AuditLog.countDocuments(filter),
    ])

    return res.json({
      data: rows,
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    })
  } catch (error) {
    return serverError(res, 'list failed', error)
  }
}

/**
 * What the filters may offer.
 *
 * The declared catalogue rather than a distinct() over the rows. A filter
 * built from what has already happened cannot offer "plan archived" until a
 * plan has been archived -- and somebody checking whether one ever was is
 * exactly who needs that option to exist.
 */
export const auditFilters = async (_req: Request, res: Response) => {
  try {
    return res.json({
      categories: CATEGORIES,
      actions: AUDIT_ACTIONS,
    })
  } catch (error) {
    return serverError(res, 'filters failed', error)
  }
}

/** A quick read of the last day, for the billing and dashboard screens. */
export const auditSummary = async (_req: Request, res: Response) => {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000)

    const [byCategory, failures, recent] = await Promise.all([
      AuditLog.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: '$category', count: { $sum: 1 } } },
      ]),
      // Failed sign-ins are the number worth seeing without asking for it.
      AuditLog.countDocuments({
        createdAt: { $gte: since },
        outcome: 'failure',
      }),
      AuditLog.find({ category: { $in: ['privileged', 'money'] } })
        .sort({ createdAt: -1 })
        .limit(8)
        .lean(),
    ])

    return res.json({
      since,
      byCategory: Object.fromEntries(byCategory.map((row) => [row._id, row.count])),
      failures,
      recent,
    })
  } catch (error) {
    return serverError(res, 'summary failed', error)
  }
}
