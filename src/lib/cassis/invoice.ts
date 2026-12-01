/**
 * Cassis invoices the wallet needs no record of to be paid, as caskade makes
 * them: what an invoice needs is in its metadata, which payers hand back with
 * PREPARE_PAYEE and COMMIT.
 *
 * The metadata is a version byte, a random nonce, the amount, the expiry, then
 * optional notes as JSON (the memo, who the payment is from or for, the
 * payer's note). The preimage is `HMAC-SHA256(secret, metadata)` under the
 * wallet's invoice secret (see `keys.ts`), so the payment hash commits to all
 * of it and no one else can work the preimage out. When the metadata comes
 * back, deriving the preimage again and checking it against the payment hash
 * proves the invoice is this wallet's and its terms were not changed.
 *
 * So the payment portal can hand out any number of invoices, and a wallet
 * whose storage was cleared still claims what it was paid.
 */
import { base64, hex } from '@scure/base'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'

const VERSION = 1
/** The version, the nonce, the amount and the expiry; the notes follow. */
const HEADER_LEN = 1 + 16 + 8 + 8

export interface Terms {
  amountMsat: number
  expiresAt: number
  memo?: string
  /** Who the payment is from or for, as the history shows it. */
  peer?: string
  /** What the payer wrote on the portal's page. */
  note?: string
}

const u64 = (value: number): Uint8Array => {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value))
  return bytes
}

export const encodeTerms = (nonce: Uint8Array, terms: Terms): Uint8Array => {
  const notes: Record<string, string> = {}
  if (terms.memo !== undefined) notes.memo = terms.memo
  if (terms.peer !== undefined) notes.peer = terms.peer
  if (terms.note !== undefined) notes.note = terms.note
  return concatBytes(
    new Uint8Array([VERSION]),
    nonce,
    u64(terms.amountMsat),
    u64(terms.expiresAt),
    Object.keys(notes).length ? utf8ToBytes(JSON.stringify(notes)) : new Uint8Array(),
  )
}

export const decodeTerms = (bytes: Uint8Array): Terms | undefined => {
  if (bytes.length < HEADER_LEN || bytes[0] !== VERSION) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const amountMsat = Number(view.getBigUint64(17))
  const expiresAt = Number(view.getBigUint64(25))
  let notes: Record<string, unknown> = {}
  if (bytes.length > HEADER_LEN) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(HEADER_LEN)))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
      notes = parsed as Record<string, unknown>
    } catch {
      return undefined
    }
  }
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  return {
    amountMsat,
    expiresAt,
    ...(text(notes.memo) !== undefined ? { memo: text(notes.memo) } : {}),
    ...(text(notes.peer) !== undefined ? { peer: text(notes.peer) } : {}),
    ...(text(notes.note) !== undefined ? { note: text(notes.note) } : {}),
  }
}

export const preimageOf = (secret: Uint8Array, metadata: Uint8Array): Uint8Array => hmac(sha256, secret, metadata)

/** An invoice's metadata (base64, as invoices carry it) and its preimage: random, so no two invoices share a hash. */
export const issueTerms = (secret: Uint8Array, terms: Terms): { metadata: string; preimage: Uint8Array } => {
  const bytes = encodeTerms(randomBytes(16), terms)
  return { metadata: base64.encode(bytes), preimage: preimageOf(secret, bytes) }
}

/**
 * The preimage and terms of the invoice for `paymentHash` that `metadata`
 * belongs to, if it is one of this wallet's and has not expired at `now`.
 */
export const openTerms = (
  secret: Uint8Array,
  paymentHash: string,
  metadata: string | null | undefined,
  now: number,
): { preimage: Uint8Array; terms: Terms } | undefined => {
  if (!metadata) return undefined
  let bytes: Uint8Array
  try {
    bytes = base64.decode(metadata)
  } catch {
    return undefined
  }
  const preimage = preimageOf(secret, bytes)
  if (hex.encode(sha256(preimage)) !== paymentHash) return undefined
  const terms = decodeTerms(bytes)
  if (!terms || terms.expiresAt <= now) return undefined
  return { preimage, terms }
}
