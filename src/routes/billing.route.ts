import express from 'express'

import {
  beginCheckout,
  cancelMySubscription,
  confirmCheckout,
  flutterwaveWebhook,
  listPlans,
  myBilling,
} from '../controllers/billing.controller.js'
import { authenticate } from '../middlewares/auth.middleware.js'
import { billingLimiter, billingReadLimiter } from '../middlewares/rateLimit.js'

const router = express.Router()

/**
 * The webhook is mounted before `authenticate` on purpose.
 *
 * Flutterwave is a machine with no session, so there is nothing to
 * authenticate. What stands in for it is the shared secret in the `verif-hash`
 * header, checked inside the handler, and the fact that a verified webhook
 * still only tells us which transaction to go and ask about -- the payload
 * itself is never the authority for granting anything.
 *
 * @swagger
 * /api/billing/webhook:
 *   post:
 *     summary: Flutterwave payment notifications
 *     tags: [Billing]
 *     responses:
 *       200: { description: Received. Always, so the provider stops retrying. }
 *       401: { description: Missing or wrong secret hash }
 */
router.post('/webhook', flutterwaveWebhook)

/**
 * @swagger
 * /api/billing/plans:
 *   get:
 *     summary: Plans currently on sale
 *     tags: [Billing]
 */
router.get('/plans', listPlans)

router.use(authenticate)

/**
 * @swagger
 * /api/billing/checkout:
 *   post:
 *     summary: Open a checkout, or return the one already open
 *     tags: [Billing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: A link to pay at, and the reference it is under }
 *       504: { description: The provider could not be reached. Do not pay again. }
 */
router.post('/checkout', billingLimiter, beginCheckout)

/**
 * Called when the browser comes back from Flutterwave. The query string it
 * arrives with is ignored; only the reference is used, and the provider is
 * asked what actually happened.
 */
router.get('/confirm', billingLimiter, confirmCheckout)
router.post('/confirm', billingLimiter, confirmCheckout)

/**
 * A subscription and what it entitles its subject to.
 *
 * The caller's own by default. `?payerType=community&communityId=...` asks
 * about a community instead, for any member of it -- the community features
 * are weighed against the community, and a screen that cannot read that
 * standing cannot offer to fix it. `canManage` says whether this particular
 * member is the owner, which is who may actually buy or cancel.
 *
 * Rate limited, which it was not before. That mattered less when it only ever
 * answered about the caller; it now takes a caller-chosen community id and
 * does around ten reads per call. Its own limiter rather than the payment
 * one: a screen asks this on load, and 12 a minute would 429 a reader for
 * opening a few communities.
 */
router.get('/me', billingReadLimiter, myBilling)

/**
 * Stopping a renewal.
 *
 * POST rather than DELETE because nothing is deleted: the subscription keeps
 * running to the end of the period that has already been paid for, and only
 * the next charge is called off.
 *
 * @swagger
 * /api/billing/cancel:
 *   post:
 *     summary: Stop a subscription renewing
 *     tags: [Billing]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Will not renew. Access continues to accessUntil. }
 *       403: { description: Only a community owner may cancel its plan }
 *       404: { description: Nothing to cancel }
 *       502: { description: The provider would not stop it. Escalated. }
 */
router.post('/cancel', billingLimiter, cancelMySubscription)

export default router
