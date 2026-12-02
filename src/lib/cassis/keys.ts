/**
 * Cassis secrets, derived from the wallet's credentials when it is unlocked
 * and only held in memory until it locks.
 *
 * Every secret comes from a 64-byte seed: the BIP39 seed of the wallet's
 * mnemonic (passkey wallets derive one too), or `HMAC-SHA512` of its bare
 * private key. From the seed, as `cassis-core`'s `NodeKeys` does, and never
 * an ephemeral key:
 *
 * - `HMAC-SHA512(seed, "cassis/receiver")[..32]`: the receiver endpoint,
 *   which the wallet's invoices name and which serves its `cop://` links,
 *   so a printed link keeps working;
 * - `HMAC-SHA512(seed, "cassis/peer-derived" || peer)[..32]`, `peer` being
 *   the other side's 32 key bytes: the endpoint the wallet talks to that
 *   peer from, routers and order servers alike (see `peerKey`). Stable, so
 *   the peer knows the wallet again, and unlinkable to what other peers see.
 *
 * So a wallet restored from the same 12 words has the same Cassis identity
 * as in caskade. Invoice preimages are keyed with
 * `SHA-256("arkade-wallet/cassis-invoice-preimage" || seed)` (see
 * `invoice.ts`).
 */
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { mnemonicToSeedSync } from '@scure/bip39'
import { hex } from '@scure/base'

export interface CassisKeys {
  /** Secret of the receiver endpoint. */
  iroh: Uint8Array
  /** What the key for each peer derives from (see `peerKey`). */
  seed: Uint8Array
  /** Key of every invoice preimage. */
  invoice: Uint8Array
}

const label = (seed: Uint8Array, name: string) => hmac(sha512, seed, utf8ToBytes(`cassis/${name}`)).slice(0, 32)

export const keysFromSeed = (seed: Uint8Array): CassisKeys => ({
  iroh: label(seed, 'receiver'),
  seed,
  invoice: sha256(concatBytes(utf8ToBytes('arkade-wallet/cassis-invoice-preimage'), seed)),
})

/** The secret of the endpoint the wallet talks to `peer` (an iroh id, hex) from. */
export const peerKey = (keys: CassisKeys, peer: string): Uint8Array => {
  const id = hex.decode(peer.trim().toLowerCase())
  if (id.length !== 32) throw new Error('a peer id is 32 bytes')
  return hmac(sha512, keys.seed, concatBytes(utf8ToBytes('cassis/peer-derived'), id)).slice(0, 32)
}

export const seedFromMnemonic = (mnemonic: string): Uint8Array => mnemonicToSeedSync(mnemonic)

export const seedFromPrivateKey = (privateKey: Uint8Array): Uint8Array =>
  hmac(sha512, utf8ToBytes('arkade-wallet/cassis-seed'), privateKey)

let current: CassisKeys | undefined
const listeners = new Set<() => void>()

/** Set when the wallet unlocks, cleared (`undefined`) when it locks. */
export const setCassisKeys = (keys: CassisKeys | undefined) => {
  current = keys
  for (const listener of listeners) listener()
}

export const getCassisKeys = (): CassisKeys | undefined => current

export const subscribeCassisKeys = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
