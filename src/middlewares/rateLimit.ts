import type { Request, Response } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'

/**
 * How often one caller may ask.
 *
 * Until now there was nothing here at all, which mattered more once money was
 * involved: every checkout and every confirmation is an authenticated call to
 * Flutterwave under our secret key, so an unthrottled loop against those
 * endpoints does not just cost us CPU -- it spends the provider rate limit that
 * reconciliation depends on, and reconciliation is the only thing that finds a
 * payment the webhook lost. Someone hammering /confirm could therefore make us
 * unable to discover a stranger's completed payment.
 *
 * Three buckets, because the risks are different:
 *
 *   `general`   everything. Wide enough that a normal session never notices.
 *   `sensitive` sign-in, registration, password reset. Narrow, because these
 *               are the endpoints worth guessing at.
 *   `billing`   anything that reaches the payment provider, keyed per account
 *               rather than per address.
 *
 * Keyed per account where there is one. Reading on a phone network means
 * sharing an address with a town, and an IP bucket would let one person's
 * retries lock out everybody behind the same carrier NAT.
 */

/** Counts the signed-in account; falls back to the address for anonymous calls. */
function perUserOrIp(req: Request, res: Response): string {
  // ipKeyGenerator normalises IPv6 to a /64 -- without it a single client can
  // walk its own address space and get a fresh bucket for every request.
  return req.user?.id ? `u:${req.user.id}` : ipKeyGenerator(req.ip ?? '', 64)
}

const tooMany = (message: string) => (_req: Request, res: Response) =>
  res.status(429).json({ message })

/** The broad ceiling. Generous: this is a backstop, not a policy. */
export const generalLimiter = rateLimit({
  windowMs: 60_000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perUserOrIp,
  handler: tooMany('You are going a little fast. Try again in a moment.'),
  /*
    The payment webhook is never limited here.

    Flutterwave retries a failed delivery three times and then stops forever.
    Throttling it would turn a burst of legitimate notifications into payments
    we never hear about -- and the endpoint is already gated on a shared secret,
    so an unauthenticated flood is rejected before it reaches anything.
  */
  skip: (req) => req.path === '/api/billing/webhook',
})

/** Sign-in, registration, password reset: slow enough to make guessing dull. */
export const sensitiveLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req, res) => perUserOrIp(req, res),
  // Successful sign-ins do not count. Someone who keeps getting it right is
  // not the person this is for.
  skipSuccessfulRequests: true,
  handler: tooMany('Too many attempts. Please wait a few minutes and try again.'),
})

/**
 * Billing reads: dearer than an ordinary request, cheaper than a payment.
 *
 * `/billing/me` costs around ten queries and now takes a caller-chosen
 * community id, so the general 300-a-minute allowance is loose for it. The
 * payment limiter is far too tight in the other direction: this is a read a
 * screen makes on load, and a reader opening a few communities in a minute
 * would meet a 429 on a page that is only trying to tell them what their plan
 * is. Sixty is more than any person does by hand and a fraction of what a
 * loop wants.
 */
export const billingReadLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perUserOrIp,
  handler: tooMany('Too many requests. Give it a moment.'),
})

/**
 * Anything that spends our Flutterwave quota.
 *
 * Tight on purpose. A person pays a handful of times a year; a loop does it
 * continuously, and each iteration is a call we make to the provider.
 */
export const billingLimiter = rateLimit({
  windowMs: 60_000,
  limit: 12,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: perUserOrIp,
  handler: tooMany('Too many payment requests. Wait a minute before trying again.'),
})
