/**
 * Cassis secrets, derived from the wallet's credentials when it is unlocked
 * and only held in memory until it locks.
 *
 * Every secret comes from a 64-byte seed: the BIP39 seed of the wallet's
 * mnemonic (passkey wallets derive one too), or `HMAC-SHA512` of its bare
 * private key. From the seed, as `cassis-core`'s `NodeKeys` does:
 *
 * - `HMAC-SHA512(seed, "cassis/iroh")[..32]`: the payee endpoint, which signs
 *   the wallet's invoices and answers PREPARE_PAYEE and COMMIT;
 * - `HMAC-SHA512(seed, "cassis/order")[..32]`: the payment portal's endpoint,
 *   stable so a printed `cop://` link keeps working.
 *
 * So a wallet restored from the same 12 words has the same Cassis identity as
 * in caskade. Invoice preimages are keyed with
 * `SHA-256("arkade-wallet/cassis-invoice-preimage" || seed)` (see
 * `invoice.ts`).
 */
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { mnemonicToSeedSync } from '@scure/bip39'

export interface CassisKeys {
  /** Secret of the payee endpoint. */
  iroh: Uint8Array
  /** Secret of the payment portal's endpoint. */
  order: Uint8Array
  /** Key of every invoice preimage. */
  invoice: Uint8Array
}

const label = (seed: Uint8Array, name: string) => hmac(sha512, seed, utf8ToBytes(`cassis/${name}`)).slice(0, 32)

export const keysFromSeed = (seed: Uint8Array): CassisKeys => ({
  iroh: label(seed, 'iroh'),
  order: label(seed, 'order'),
  invoice: sha256(concatBytes(utf8ToBytes('arkade-wallet/cassis-invoice-preimage'), seed)),
})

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
