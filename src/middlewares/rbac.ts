import type { Request, Response, NextFunction } from 'express'
import User from '../models/User.js'
import {
  effectiveCapabilities,
  FALLBACK_ADMIN_ROLE,
  type AdminCapability,
  type AdminRole,
} from '../models/adminRole.js'

// RBAC gate for admin-only routes. Runs AFTER `authenticate` (which sets
// req.user.id from the JWT). The role is verified against the database on every
// request — not trusted from the token — so revoking an admin takes effect
// immediately without waiting for the access token to expire.
export const requireAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user?.id
    if (!userId) {
      res.status(401).json({ message: 'Unauthorized' })
      return
    }

    const user = await User.findById(userId).select('role adminRole').lean()
    if (!user || user.role !== 'admin') {
      res.status(403).json({ message: 'Admin access required' })
      return
    }

    req.user!.role = 'admin'
    /*
      Carried on the request so a capability check later in the chain does not
      have to read the user again. Still read from the database here on every
      request, never from the token, so demoting somebody takes effect at once
      rather than whenever their access token happens to expire.

      Left ABSENT when the account has no role recorded, rather than filled in
      with 'manager' here. The fallback still happens, in `requireCapability`,
      but it has to be able to tell an assumed role from a chosen one -- see
      `GRANTED_BY_ROLE_ONLY`.
    */
    req.user!.adminRole = user.adminRole as AdminRole | undefined
    next()
  } catch {
    res.status(500).json({ message: 'Authorization check failed' })
  }
}

/**
 * Requires one capability, on top of being an administrator.
 *
 * Mounted per route rather than per router: the admin panel is one surface
 * with several jobs behind it, and "which admins may stop payments" is not a
 * question a router prefix can answer.
 *
 * Falls back to `manager` for an admin with no role recorded -- the accounts
 * that predate this -- for everything manager could do when the fallback was
 * written. A capability added to manager afterwards is not conferred by the
 * fallback: grandfathering is for keeping what somebody had, never for
 * handing out something new that nobody granted them.
 */
export const requireCapability =
  (capability: AdminCapability) =>
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const recorded = req.user?.adminRole as AdminRole | undefined
    const role = recorded ?? FALLBACK_ADMIN_ROLE

    /*
      Resolved from the role RECORDED on the account, not from the fallback
      alone, because the two differ for capabilities added after roles
      existed -- see `GRANTED_BY_ROLE_ONLY`. An administrator with no role on
      their account keeps everything a pre-roles admin could do, and gains
      nothing that was invented afterwards.
    */
    if (!effectiveCapabilities(recorded).includes(capability)) {
      res.status(403).json({
        message: recorded
          ? 'Your admin role does not allow this'
          : 'This needs an admin role to be set on your account first',
        needed: capability,
        role,
      })
      return
    }

    next()
  }
