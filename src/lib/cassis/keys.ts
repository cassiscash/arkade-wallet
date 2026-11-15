/**
 * Cassis secrets, derived from the wallet's own signing key.
 *
 * The wallet holds either a mnemonic or a bare private key, so nothing here
 * assumes a seed: every secret is the hash of a BIP-340 signature with
 * aux_rand = 0 over a fixed label. That signature is unique for a key and a
 * message, so the secret is reproducible from the key alone, never stored,
 * and never touches the key bytes themselves. Both wallet identities
 * (`SingleKey`, `MnemonicIdentity`) sign deterministically.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes, concatBytes } from '@noble/hashes/utils.js'

export interface DeterministicSigner {
  signSchnorrDeterministic(messageHash: Uint8Array): Promise<Uint8Array>
}

export const canDeriveCassisSecrets = (identity: unknown): identity is DeterministicSigner =>
  typeof (identity as Partial<DeterministicSigner> | undefined)?.signSchnorrDeterministic === 'function'

const TAG = 'arkade-wallet/cassis/v1/'

const deriveSecret = async (identity: DeterministicSigner, label: string): Promise<Uint8Array> => {
  const tag = utf8ToBytes(TAG + label)
  const signature = await identity.signSchnorrDeterministic(sha256(tag))
  return sha256(concatBytes(tag, signature))
}

/** Secret key of the wallet's iroh endpoint: the payee identity invoices name. */
export const irohSecret = (identity: DeterministicSigner): Promise<Uint8Array> => deriveSecret(identity, 'iroh')

/** Preimage of an invoice, from the public nonce stored with its record. */
export const invoicePreimage = (identity: DeterministicSigner, nonce: string): Promise<Uint8Array> =>
  deriveSecret(identity, `preimage/${nonce}`)
