// Augments Express's Request with the authenticated user attached by the
// `authenticate` middleware (decoded JWT payload).
import 'express'

export interface AuthUser {
  /**
   * Which kind of administrator, set by `requireAdmin` from the database.
   *
   * Never read from the token: an access token outlives a demotion, and a
   * permission that survives being revoked is not a permission.
   */
  adminRole?: 'owner' | 'manager' | 'support'
  id: string
  // Populated by the `requireAdmin` RBAC middleware after a DB role check.
  role?: 'user' | 'admin'
  iat?: number
  exp?: number
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser
    }
  }
}

export {}
