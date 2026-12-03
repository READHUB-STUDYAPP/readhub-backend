import express from 'express'

import {
  decideAuthorVerification,
  followAuthor,
  getAuthor,
  getAuthorDashboard,
  getMyAuthorProfile,
  getPriceSplit,
  listAuthors,
  listBook,
  listPendingAuthors,
  listReviews,
  requestVerification,
  unlistBook,
  upsertAuthorProfile,
  upsertReview,
} from '../controllers/author.controller.js'
import {
  startKycUpload,
  submitKyc,
  myKycStatus,
} from '../controllers/kyc.controller.js'
import {
  cancelWithdrawal,
  getEarnings,
  getWallet,
  requestWithdrawal,
} from '../controllers/wallet.controller.js'
import { authenticate } from '../middlewares/auth.middleware.js'
import { billingLimiter, billingReadLimiter } from '../middlewares/rateLimit.js'
import { requireAdmin, requireCapability } from '../middlewares/rbac.js'

const router = express.Router()

router.use(authenticate)

/**
 * @swagger
 * /api/authors/me:
 *   get:
 *     summary: The caller's own author profile
 *     tags: [Authors]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: The profile, or null if they have not made one }
 */
router.get('/me', getMyAuthorProfile)
router.put('/me', upsertAuthorProfile)
/*
  Verification used to be this one call: it flipped the profile to `pending`
  and gave a reviewer a pen name and a biography to decide on, which is not a
  decision. It stays for clients that have not been updated, and the real
  route is the three below -- upload a document, submit it, check back.
*/
router.post('/me/verify', requestVerification)

/** A presigned PUT into the PRIVATE bucket. The file never touches us. */
router.post('/me/kyc/upload', startKycUpload)
/** Files the submission and joins the review queue. */
router.post('/me/kyc', submitKyc)
/** Where the author stands, including why they were turned down. */
router.get('/me/kyc', myKycStatus)
router.get('/me/dashboard', getAuthorDashboard)

/*
  The wallet.

  Read freely; asking for money is rate limited like every other route that
  commits us to something. A withdrawal request is cheap for the author and
  expensive for us -- it is a row a person has to act on, and a loop of them
  is a queue nobody can clear.
*/
router.get('/me/wallet', billingReadLimiter, getWallet)
router.get('/me/earnings', billingReadLimiter, getEarnings)
router.post('/me/withdrawals', billingLimiter, requestWithdrawal)
/* Correcting a mistyped amount, while nobody has acted on it yet. */
router.post('/me/withdrawals/:withdrawalId/cancel', billingLimiter, cancelWithdrawal)

/**
 * @swagger
 * /api/authors/me/pricing:
 *   get:
 *     summary: What a price leaves the author, at the commission rate in force
 *     tags: [Authors]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: priceMinor, required: true, schema: { type: integer, minimum: 0 } }
 *       - { in: query, name: currency, schema: { type: string, default: NGN } }
 *     responses:
 *       200: { description: price, commission and earnings, all in minor units }
 *       400: { description: Not a whole, non-negative number of minor units }
 */
router.get('/me/pricing', getPriceSplit)

/*
  Submitting a listing no longer publishes it. This puts it in the review
  queue; an administrator decides it under /api/admin/books/listings, and only
  an approval makes it visible to readers.
*/
router.post('/me/books', listBook)
router.delete('/me/books/:bookId', unlistBook)

/**
 * @swagger
 * /api/authors/pending:
 *   get:
 *     summary: The verification queue
 *     description: Admin only. Verification is a human judgement about authorship.
 *     tags: [Authors]
 *     security: [{ bearerAuth: [] }]
 */
/*
  Gated on the capability, not merely on being an administrator.

  `support` is deliberately denied `authors.verify` so it cannot open an
  identity document -- which bought nothing while these two routes, which
  decide the same question, asked only for `requireAdmin`.
*/
router.get('/pending', requireAdmin, requireCapability('authors.verify'), listPendingAuthors)
router.patch(
  '/:authorId/verification',
  requireAdmin,
  requireCapability('authors.verify'),
  decideAuthorVerification,
)

router.get('/', listAuthors)
router.get('/:authorId', getAuthor)
router.post('/:authorId/follow', followAuthor)

router.get('/books/:bookId/reviews', listReviews)
router.put('/books/:bookId/reviews', upsertReview)

export default router
