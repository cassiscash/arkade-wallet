/**
 * `invoiceRequest` helpers: what an offer is worth in msat, and how long the
 * invoice answering it should live.
 */
import { Currencies } from '../../types'

/** Bitcoin units an offer may name. Anything else goes through the fiat rates. */
const BITCOIN_UNITS: Record<string, number> = {
  MSAT: 1,
  MSATS: 1,
  SAT: 1000,
  SATS: 1000,
  BTC: 100_000_000_000,
}

const DEFAULT_EXPIRY_SECS = 15 * 60
const MIN_EXPIRY_SECS = 60
const MAX_EXPIRY_SECS = 24 * 60 * 60

/**
 * The offer in msat, or `undefined` when the wallet cannot price `currency`.
 * Fiat goes through `fromFiatAmount` (fiat -> sats at the wallet's rate).
 */
export const offerMsat = (
  amount: string,
  currency: string,
  fromFiatAmount: (amount: number, currency: Currencies) => number,
): number | undefined => {
  const value = Number(amount)
  if (!/^\d+(\.\d+)?$/.test(amount.trim()) || !Number.isFinite(value) || value <= 0) return undefined
  const code = currency.trim().toUpperCase()
  const unit = BITCOIN_UNITS[code]
  if (unit) return Math.floor(value * unit)
  if (code === Currencies.BTC || !(Object.values(Currencies) as string[]).includes(code)) return undefined
  const sats = fromFiatAmount(value, code as Currencies)
  return Number.isFinite(sats) && sats > 0 ? Math.floor(sats) * 1000 : undefined
}

/** Seconds in an ISO 8601 duration such as `PT15M` or `P1DT2H`, or `undefined`. */
export const isoDurationSecs = (duration: string): number | undefined => {
  const match = duration
    .trim()
    .match(
      /^P(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/,
    )
  if (!match || duration.trim() === 'P' || duration.trim().endsWith('T')) return undefined
  const [, weeks, days, hours, minutes, seconds] = match.map((part) => Number(part ?? 0))
  return Math.round(weeks * 604800 + days * 86400 + hours * 3600 + minutes * 60 + seconds)
}

/** How long an invoice answering an offer lives: its `expiresIn`, within sane bounds. */
export const offerExpirySecs = (expiresIn?: string): number => {
  const secs = expiresIn ? isoDurationSecs(expiresIn) : undefined
  if (!secs) return DEFAULT_EXPIRY_SECS
  return Math.min(Math.max(secs, MIN_EXPIRY_SECS), MAX_EXPIRY_SECS)
}
