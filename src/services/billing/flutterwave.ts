import crypto from 'crypto'

import { type CurrencyCode, fromMajorUnits, type Money, toMajorUnits } from '../../models/money.js'

/**
 * The only place that talks to Flutterwave.
 *
 * Every call here can fail in three ways that must not be confused:
 *
 *   refused   the provider answered, and the answer was no. Final.
 *   failed    the provider answered with an error we can read. Usually final.
 *   unknown   we never got an answer -- a timeout, a dropped socket, a 502.
 *
 * The third is the dangerous one. A timeout on a call that takes money means
 * the money may or may not have moved, and the only safe response is to ask
 * again what happened rather than to try again to make it happen. Nothing in
 * this file retries a call that could charge somebody; it reports `unknown` and
 * lets the caller verify.
 */

const BASE = 'https://api.flutterwave.com/v3'
const TIMEOUT_MS = 20_000

export interface FlwConfig {
  secretKey: string
  webhookHash: string
  configured: boolean
  reason?: string
}

/**
 * Credentials, read at call time rather than at import.
 *
 * Read once at module load, a deploy that adds the keys would need a restart to
 * notice, and the failure in between looks like "payments are broken" rather
 * than "payments are not configured".
 */
export function flwConfig(): FlwConfig {
  const secretKey = process.env.FLW_SECRET_KEY ?? ''
  const webhookHash = process.env.FLW_WEBHOOK_HASH ?? ''

  if (!secretKey) {
    return { secretKey, webhookHash, configured: false, reason: 'FLW_SECRET_KEY is not set' }
  }
  if (!webhookHash) {
    return { secretKey, webhookHash, configured: false, reason: 'FLW_WEBHOOK_HASH is not set' }
  }
  return { secretKey, webhookHash, configured: true }
}

export type FlwOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; kind: 'failed'; message: string; status?: number }
  /** We do not know whether it happened. Never retry blind; verify. */
  | { ok: false; kind: 'unknown'; message: string }

async function call<T>(
  path: string,
  init: { method: string; body?: unknown },
): Promise<FlwOutcome<T>> {
  const config = flwConfig()
  if (!config.configured) {
    return { ok: false, kind: 'failed', message: config.reason ?? 'Flutterwave is not configured' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    const response = await fetch(`${BASE}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    })

    const text = await response.text()
    let parsed: { status?: string; message?: string; data?: T } = {}
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      // A body we cannot read from a status we can is still an answer.
      return {
        ok: false,
        kind: 'failed',
        message: `Flutterwave sent an unreadable response (${response.status})`,
        status: response.status,
      }
    }

    /*
      5xx is not a refusal. It means the request may have been processed before
      whatever broke, so it is reported as unknown and verified rather than
      treated as a clean failure and retried.
    */
    if (response.status >= 500) {
      return {
        ok: false,
        kind: 'unknown',
        message: parsed.message ?? `Flutterwave returned ${response.status}`,
      }
    }

    if (!response.ok || parsed.status === 'error') {
      return {
        ok: false,
        kind: 'failed',
        message: parsed.message ?? `Flutterwave returned ${response.status}`,
        status: response.status,
      }
    }

    return { ok: true, data: parsed.data as T }
  } catch (error) {
    // Aborts and network errors both land here, and both mean "we do not know".
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, kind: 'unknown', message }
  } finally {
    clearTimeout(timer)
  }
}

/* ----------------------------------------------------------- payment plans */

export interface FlwPaymentPlan {
  id: number
  name: string
  amount: number
  interval: string
  currency: string
  status: string
}

export async function createPaymentPlan(input: {
  name: string
  money: Money
  interval: string
}): Promise<FlwOutcome<FlwPaymentPlan>> {
  return call<FlwPaymentPlan>('/payment-plans', {
    method: 'POST',
    body: {
      name: input.name,
      // Flutterwave takes the major unit; the conversion happens only here.
      amount: toMajorUnits(input.money),
      interval: input.interval,
      currency: input.money.currency,
    },
  })
}

/** Stops future charges against a plan. Existing subscribers are unaffected. */
export async function deactivatePaymentPlan(planId: string): Promise<FlwOutcome<unknown>> {
  return call(`/payment-plans/${planId}`, { method: 'PUT', body: { status: 'cancelled' } })
}

/* --------------------------------------------------------------- checkout */

export interface FlwCheckout {
  link: string
}

export async function createCheckout(input: {
  txRef: string
  money: Money
  customerEmail: string
  customerName?: string
  redirectUrl: string
  paymentPlanId?: string
  meta?: Record<string, unknown>
}): Promise<FlwOutcome<FlwCheckout>> {
  return call<FlwCheckout>('/payments', {
    method: 'POST',
    body: {
      tx_ref: input.txRef,
      amount: toMajorUnits(input.money),
      currency: input.money.currency,
      redirect_url: input.redirectUrl,
      // Present only for a subscription. Its absence is what makes a one-off.
      payment_plan: input.paymentPlanId,
      customer: { email: input.customerEmail, name: input.customerName },
      meta: input.meta,
      customizations: { title: 'ReadHub' },
    },
  })
}

/* ----------------------------------------------------------- verification */

export interface FlwTransaction {
  id: number
  tx_ref: string
  flw_ref?: string
  status: string
  amount: number
  currency: string
  customer?: { email?: string; name?: string }
  payment_plan?: number | string
  processor_response?: string
}

/** The truth about one transaction, asked for by Flutterwave's own id. */
export async function verifyTransaction(
  transactionId: string,
): Promise<FlwOutcome<FlwTransaction>> {
  return call<FlwTransaction>(`/transactions/${transactionId}/verify`, { method: 'GET' })
}

/**
 * The truth about one transaction, asked for by *our* reference.
 *
 * This is what makes a timeout survivable. When a checkout call never answered,
 * we do not know whether a transaction exists -- but we know the reference we
 * sent, so we can ask about it rather than start another payment.
 */
export async function verifyByReference(txRef: string): Promise<FlwOutcome<FlwTransaction>> {
  return call<FlwTransaction>(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`, {
    method: 'GET',
  })
}

/* -------------------------------------------------------- subscriptions */

export interface FlwSubscription {
  id: number
  plan: number
  customer?: { customer_email?: string }
  status: string
}

/**
 * Subscriptions, looked up every way we have.
 *
 * Email alone is not enough. Flutterwave bills the customer under a masked
 * address of its own -- `ravesb_<hash>_someone@gmail.com` -- so the address we
 * hold for a reader never matches, and the address they use is only learned
 * from the transaction after the fact. On top of that the subscription is
 * created asynchronously, so an immediate lookup can correctly find nothing.
 *
 * So: ask by email when we have one, and by payment plan as well. A plan is
 * the one identifier we always know, because we created it.
 */
export async function listSubscriptions(filters: {
  email?: string
  planId?: string
}): Promise<FlwOutcome<FlwSubscription[]>> {
  const query = new URLSearchParams()
  if (filters.email) query.set('email', filters.email)
  if (filters.planId) query.set('plan', filters.planId)

  const suffix = query.toString()
  return call<FlwSubscription[]>(`/subscriptions${suffix ? `?${suffix}` : ''}`, { method: 'GET' })
}

export async function cancelSubscription(id: string): Promise<FlwOutcome<unknown>> {
  return call(`/subscriptions/${id}/cancel`, { method: 'PUT' })
}

/* ------------------------------------------------------------- webhooks */

/**
 * Whether a webhook really came from Flutterwave.
 *
 * Flutterwave signs with a shared secret in the `verif-hash` header -- a plain
 * equality, not an HMAC over the body, which is weaker than it sounds and is
 * exactly why the payload is never trusted on its own: a verified webhook still
 * only tells us *which* transaction to go and verify.
 *
 * Compared in constant time. A timing-variable compare on a shared secret leaks
 * it a byte at a time to anyone willing to send enough requests.
 */
export function isSignedByFlutterwave(header: string | undefined): boolean {
  const { webhookHash, configured } = flwConfig()
  if (!configured || !header) return false

  const expected = Buffer.from(webhookHash)
  const received = Buffer.from(header)
  if (expected.length !== received.length) return false

  return crypto.timingSafeEqual(expected, received)
}

/** Flutterwave reports major units; this is the only way back in. */
export function paidAmountMinor(transaction: FlwTransaction): number | undefined {
  const currency = transaction.currency as CurrencyCode
  if (typeof transaction.amount !== 'number') return undefined
  return fromMajorUnits(transaction.amount, currency)
}
