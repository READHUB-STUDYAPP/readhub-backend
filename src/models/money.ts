/**
 * How money is written down, in one place.
 *
 * Always an integer of the currency's minor unit -- kobo, cents -- and never a
 * float. 0.1 + 0.2 is not 0.3 in binary floating point, and a rounding error in
 * a price is a rounding error in somebody's bank account. Mongo would store a
 * JavaScript number as a double either way, so the discipline has to be ours.
 *
 * The currency travels with the amount rather than being assumed. Today
 * everything is NGN; the moment a second currency exists, an amount without one
 * is ambiguous, and ambiguity in money is the expensive kind.
 */

export type CurrencyCode = 'NGN' | 'USD' | 'GHS' | 'KES' | 'ZAR'

export const SUPPORTED_CURRENCIES: CurrencyCode[] = ['NGN', 'USD', 'GHS', 'KES', 'ZAR']

/** Minor units per major unit. All of these are 100, but say it rather than assume it. */
const MINOR_UNITS: Record<CurrencyCode, number> = {
  NGN: 100,
  USD: 100,
  GHS: 100,
  KES: 100,
  ZAR: 100,
}

export interface Money {
  /** Integer, in minor units. 150000 is ₦1,500.00. */
  amountMinor: number
  currency: CurrencyCode
}

export function isSupportedCurrency(value: unknown): value is CurrencyCode {
  return typeof value === 'string' && (SUPPORTED_CURRENCIES as string[]).includes(value)
}

/**
 * Minor units to the major amount a payment provider expects.
 *
 * Flutterwave takes amounts in the major unit, so this is the one place the
 * conversion happens -- going out to them, never coming back in.
 */
export function toMajorUnits(money: Money): number {
  return money.amountMinor / MINOR_UNITS[money.currency]
}

/**
 * A provider's major-unit amount back into minor units.
 *
 * Rounded, because a provider that answers 1500.0000001 for ₦1,500 must not
 * become 149999 kobo and fail an equality check that should have passed.
 */
export function fromMajorUnits(amount: number, currency: CurrencyCode): number {
  return Math.round(amount * MINOR_UNITS[currency])
}

/** For display and for logs. Not for arithmetic. */
export function formatMoney(money: Money): string {
  const major = toMajorUnits(money)
  return `${money.currency} ${major.toFixed(2)}`
}
