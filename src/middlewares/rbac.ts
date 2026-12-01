import type { Request, Response, NextFunction } from 'express'
import User from '../models/User.js'
import { adminCan, type AdminCapability, type AdminRole } from '../models/adminRole.js'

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
    */
    req.user!.adminRole = (user.adminRole as AdminRole | undefined) ?? 'manager'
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
 * that predate this. Manager is the tier that can run the product but cannot
 * invite administrators or halt payments, which is the right thing to assume
 * about somebody whose access was granted before those powers were separable.
 */
export const requireCapability =
  (capability: AdminCapability) =>
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const role = (req.user?.adminRole as AdminRole | undefined) ?? 'manager'

    if (!adminCan(role, capability)) {
      res.status(403).json({
        message: 'Your admin role does not allow this',
        needed: capability,
        role,
      })
      return
    }

    next()
  }
