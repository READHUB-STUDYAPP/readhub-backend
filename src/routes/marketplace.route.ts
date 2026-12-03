import express from 'express'

import {
  buyMarketplaceBook,
  getMarketplaceBook,
  listMarketplaceBooks,
} from '../controllers/marketplace.controller.js'
import { authenticate } from '../middlewares/auth.middleware.js'
import { billingLimiter } from '../middlewares/rateLimit.js'

const router = express.Router()

/*
  Signed in throughout, including for browsing.

  Not because a price is a secret, but because every row carries whether this
  reader already owns it, and there is no sensible answer to that for nobody.
  A shop front for anonymous visitors is a different screen with a different
  shape, and shipping one that quietly answered `owned: false` to everyone
  would be worse than not having it.
*/
router.use(authenticate)

router.get('/books', listMarketplaceBooks)
router.get('/books/:bookId', getMarketplaceBook)

/*
  Behind the payment limiter, like every other route that spends our provider
  quota. A person buys a book a handful of times a week; a loop does it
  continuously, and each turn of it is a session we ask Flutterwave to open.
*/
router.post('/books/:bookId/checkout', billingLimiter, buyMarketplaceBook)

export default router
