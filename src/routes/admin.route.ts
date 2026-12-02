import express from 'express'
import {
  adminArchivePlan,
  adminBillingOverview,
  adminCreatePlan,
  adminListFeatures,
  adminListPlans,
  adminListSubscriptions,
  adminReconcileNow,
  adminRetryPlanSetup,
  adminSetFeatureGate,
  adminGetBillingSwitch,
  adminSetBillingSwitch,
  adminUpdatePlan,
} from '../controllers/billingAdmin.controller.js'
import {
  adminListKyc,
  adminViewKycDocument,
  adminDecideKyc,
} from '../controllers/kyc.controller.js'
import {
  adminDecideBookListing,
  adminDelistBook,
  adminGetCommission,
  adminListBookListings,
  adminSetCommission,
} from '../controllers/listingAdmin.controller.js'
import {
  auditFilters,
  auditSummary,
  listAuditLog,
} from '../controllers/auditAdmin.controller.js'
import { authenticate } from '../middlewares/auth.middleware.js'
import { requireAdmin, requireCapability } from '../middlewares/rbac.js'
import {
  getMe,
  inviteAdmin,
  listInvites,
  acceptInvite,
  getOverview,
  getReaders,
  getBooks,
} from '../controllers/admin.controller.js'

const router = express.Router()

/**
 * @swagger
 * tags:
 *   name: Admin
 *   description: Admin dashboard & admin management (RBAC-protected)
 */

/**
 * @swagger
 * /api/admin/invite/accept:
 *   post:
 *     summary: Accept an admin invitation and set up the admin account (public)
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, username, password]
 *             properties:
 *               token: { type: string }
 *               username: { type: string }
 *               password: { type: string, example: StrongPass123 }
 *     responses:
 *       201: { description: Admin account ready }
 *       400: { description: Invalid or expired invite / validation error }
 *       409: { description: Username or email already in use }
 */
// Public — the invitee is not an admin (or not logged in) yet.
router.post('/invite/accept', acceptInvite)

// Everything below requires a logged-in admin.
router.use(authenticate, requireAdmin)

/**
 * @swagger
 * /api/admin/me:
 *   get:
 *     summary: Get the current admin's profile
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Admin profile }
 *       403: { description: Admin access required }
 */
router.get('/me', getMe)

/**
 * @swagger
 * /api/admin/invite:
 *   post:
 *     summary: Invite another admin (emails an accept link)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, example: newadmin@example.com }
 *     responses:
 *       201: { description: Invitation created (returns acceptUrl) }
 *       400: { description: Invalid email }
 *       409: { description: User is already an admin }
 */
router.post('/invite', requireCapability('admins.manage'), inviteAdmin)

/**
 * @swagger
 * /api/admin/invites:
 *   get:
 *     summary: List pending admin invitations
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Pending invites }
 */
router.get('/invites', requireCapability('admins.manage'), listInvites)

/**
 * @swagger
 * /api/admin/overview:
 *   get:
 *     summary: Dashboard headline stats, weekly reading chart, popular books, recent activity
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Overview payload }
 */
router.get('/overview', getOverview)

/**
 * @swagger
 * /api/admin/readers:
 *   get:
 *     summary: Paginated readers list
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [all, active, inactive] } }
 *       - { in: query, name: sort, schema: { type: string, enum: [newest, oldest] } }
 *     responses:
 *       200: { description: Readers page }
 */
router.get('/readers', getReaders)

/**
 * @swagger
 * /api/admin/books:
 *   get:
 *     summary: Paginated library (books de-duplicated by title with reader counts)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, default: 1 } }
 *       - { in: query, name: limit, schema: { type: integer, default: 20 } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [all, active, inactive] } }
 *       - { in: query, name: sort, schema: { type: string, enum: [newest, oldest] } }
 *     responses:
 *       200: { description: Books page }
 */
router.get('/books', getBooks)

/* ------------------------------------------------------------ billing */

/*
  Everything below sits behind `requireAdmin`, applied above. Plans decide what
  is sold; gates decide what is withheld. Both are money decisions, so both
  are the administrator's alone.
*/

router.get('/billing/overview', adminBillingOverview)

// Who is subscribed, not just how many. Readable by any admin role.
router.get('/billing/subscriptions', adminListSubscriptions)

// The kill switch. New checkouts only -- renewals and cancelling continue.
router.get('/billing/switch', adminGetBillingSwitch)
router.patch('/billing/switch', requireCapability('billing.switch'), adminSetBillingSwitch)
router.post('/billing/reconcile', requireCapability('billing.reconcile'), adminReconcileNow)

router.get('/billing/plans', adminListPlans)
router.post('/billing/plans', requireCapability('billing.plans'), adminCreatePlan)
router.patch('/billing/plans/:planId', requireCapability('billing.plans'), adminUpdatePlan)
router.post('/billing/plans/:planId/retry-setup', requireCapability('billing.plans'), adminRetryPlanSetup)
router.delete('/billing/plans/:planId', requireCapability('billing.plans'), adminArchivePlan)

router.get('/billing/features', adminListFeatures)

/* ------------------------------------------------- author verification --- */

/*
  All three need `authors.verify`, the queue included.

  An earlier version left the queue open to any administrator on the reasoning
  that seeing somebody is waiting is harmless. It is not: a row carries the
  legal name exactly as it appears on the identity document, which kind of
  document it is, and the account's email. That is the most sensitive scalar
  on the record, and handing it to the one role deliberately barred from
  opening the document made the bar decorative.
*/
router.get('/authors/kyc', requireCapability('authors.verify'), adminListKyc)
router.get(
  '/authors/kyc/:submissionId/document',
  requireCapability('authors.verify'),
  adminViewKycDocument,
)
router.post(
  '/authors/kyc/:submissionId/decision',
  requireCapability('authors.verify'),
  adminDecideKyc,
)
router.patch('/billing/features/:featureKey', requireCapability('billing.gating'), adminSetFeatureGate)

/* ----------------------------------------------------- book listings & rate */

/*
  `books.review`, not `authors.verify` and not `moderation.act`.

  Reviewing a listing is a commerce judgement -- is this the book it says it
  is, at a price we are willing to put our name to -- and it carries none of
  the identity documents `authors.verify` exists to fence off. Support holds
  neither capability: it can see the panel and the log, and decides nothing.

  The rate sits behind its own capability again, because it is the only
  setting in this file that changes what somebody outside the company is paid.
*/
router.get('/books/listings', requireCapability('books.review'), adminListBookListings)
router.post(
  '/books/listings/:bookId/decision',
  requireCapability('books.review'),
  adminDecideBookListing,
)
/* Withdraws an approved listing. Copies already in readers' libraries stay. */
router.post('/books/listings/:bookId/delist', requireCapability('books.review'), adminDelistBook)

router.get('/commission', requireCapability('commission.manage'), adminGetCommission)
router.patch('/commission', requireCapability('commission.manage'), adminSetCommission)

/* -------------------------------------------------------------- audit log */

/*
  Read-only, and deliberately so.

  There is no route here to edit or delete an entry, and there should never be
  one: the value of this collection rests entirely on an administrator being
  unable to tidy it afterwards.
*/
router.get('/audit', requireCapability('audit.read'), listAuditLog)
router.get('/audit/filters', requireCapability('audit.read'), auditFilters)
router.get('/audit/summary', requireCapability('audit.read'), auditSummary)

export default router