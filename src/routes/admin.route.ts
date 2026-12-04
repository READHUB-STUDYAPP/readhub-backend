import express from 'express'
import {
  adminArchivePlan,
  adminBillingOverview,
  adminCreatePlan,
  adminListFeatures,
  adminListPlans,
  adminListSubscriptions,
  adminReconcileNow,
  adminGetYearlyDiscount,
  adminOfferYearly,
  adminRepricePlan,
  adminSetYearlyDiscount,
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
import {
  adminDecideWithdrawal,
  adminListWithdrawals,
  adminViewMandate,
} from '../controllers/wallet.controller.js'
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
/*
  Changing what a plan costs.

  Its own route rather than a field on the update, because it is not an edit:
  it archives one plan and creates another carrying everything but the price.
  A PATCH that quietly replaced the row underneath the caller would be the
  kind of surprise this codebase keeps out of the money paths.
*/
router.post('/billing/plans/:planId/reprice', requireCapability('billing.plans'), adminRepricePlan)

/*
  Paying for a year at once.

  The discount is one number for the whole catalogue, like the commission
  rate: a figure typed separately onto each yearly plan drifts until no two
  tiers agree and nobody can say what the offer is. Offering a tier as a year
  then derives the price from it on the server -- the caller never sends an
  amount, so the saving a screen advertises cannot differ from the one the
  card is charged.
*/
router.get('/billing/yearly-discount', requireCapability('billing.plans'), adminGetYearlyDiscount)
router.patch('/billing/yearly-discount', requireCapability('billing.plans'), adminSetYearlyDiscount)
router.post('/billing/plans/:planId/offer-yearly', requireCapability('billing.plans'), adminOfferYearly)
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
  Every administrator, with no capability in front of it.

  This started behind `books.review`, granted to owner and manager. The
  reasoning was sound and the outcome was not: a listing queue has to be
  cleared or authors wait, and tying it to a tier meant the queue was only as
  fast as the two roles that happened to hold it. Deciding whether a book is
  the book it claims to be, at a price we will put our name to, is a judgement
  anybody trusted with this panel can make -- and unlike identity, there is
  nothing here that some roles must not SEE. A listing is a title, a blurb and
  a price, all of it destined to be public the moment it is approved.

  Which does mean `support` is no longer a role that changes nothing. That was
  a real property, and the audit trail leaned on it -- a support account could
  not have been the one that altered the thing being investigated. It is worth
  naming rather than discovering later: every decision is still recorded with
  the administrator who made it, so the log still answers who, and it no longer
  answers "not them" for free.

  Delisting stays with review rather than above it, for the same reason the
  community rules put group deletion at moderator: the rank that can make the
  mess has to be able to clear it up. An administrator who can approve a book
  by mistake should not need to find somebody senior to take it down.

  Identity is untouched and stays behind `authors.verify`, deliberately. That
  capability exists to keep passport photographs away from roles that should
  not open them, which is a different question from who may decide a listing,
  and widening one is not a reason to widen the other.

  The rate keeps its own capability: changing what somebody outside the
  company is paid is a different act from reading it. Worth being exact,
  because the queue response does carry the rate in force and each row's
  split -- so an administrator without `commission.manage` can now read the
  current rate here, where before they could only infer it from the audit log
  (every approval records the `commissionBps` it froze). Reading it was
  already reachable; setting it still is not.
*/
router.get('/books/listings', adminListBookListings)
router.post('/books/listings/:bookId/decision', adminDecideBookListing)
/* Withdraws an approved listing. Copies already in readers' libraries stay. */
router.post('/books/listings/:bookId/delist', adminDelistBook)

/*
  Paying authors.

  Behind `commission.manage` rather than a capability of its own: both answer
  the same question -- what does somebody outside this company receive -- and
  splitting them would mean an administrator who sets the rate cannot see what
  it produced.
*/
router.get('/withdrawals', requireCapability('payouts.manage'), adminListWithdrawals)
/*
  The account number, fetched separately and recorded when it is.

  The queue deliberately does not carry it. A list that did would hand every
  payout mandate ever filed to anybody who opened the screen, which is the
  same mistake the identity queue made with a legal name -- so the number is
  read once, by the person about to make the transfer, through a route that
  writes down that they looked.
*/
router.get('/withdrawals/:withdrawalId/mandate', requireCapability('payouts.manage'), adminViewMandate)
router.post(
  '/withdrawals/:withdrawalId/decision',
  requireCapability('payouts.manage'),
  adminDecideWithdrawal,
)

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