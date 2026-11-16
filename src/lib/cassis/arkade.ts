/**
 * Cassis HTLCs on Arkade: VHTLCs, built exactly as the `cassis-arkade` adapter
 * builds them so a Rust node and this wallet agree on every address.
 *
 * - The VHTLC is `VHTLC.Script` (the six-leaf V1 script `ark-rs` builds), its
 *   preimage hash `RIPEMD160(payment_hash)`, i.e. HASH160 of the preimage.
 * - The operator rejects block-based timelocks, so every timelock is in
 *   seconds: the refund CLTV is the HTLC expiry (a unix timestamp), and the
 *   CSV delays are seconds-type sequences, which travel in the descriptor as
 *   their consensus encoding.
 * - The receiver claims with the preimage in the `condition` PSBT field, which
 *   is also where the sender reads it back from.
 *
 * `src/test/lib/cassis/arkade.test.ts` pins the golden vector `cassis-arkade`
 * tests against.
 */
import {
  ArkAddress,
  CSVMultisigTapscript,
  VHTLC,
  claimWithPreimageIdentity,
  isVtxoSpent,
  signAndSubmitOffchainTx,
  type ArkInfo,
  type Identity,
  type IndexerProvider,
  type RelativeTimelock,
  type RestArkProvider,
} from '@arkade-os/sdk'
import { readLockupFate } from '@arkade-os/swap'
import { hex } from '@scure/base'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { HtlcDescriptor, HtlcTarget } from './wasm'

/** The Arkade variant of a cassis `HtlcDescriptor`. */
export interface ArkadeDescriptor {
  /** Sender's x-only key, hex. */
  sender: string
  /** Unix seconds at which the sender alone can refund. */
  refund_locktime: number
  /** Consensus-encoded seconds-type CSV sequences. */
  unilateral_claim_delay: number
  unilateral_refund_delay: number
  unilateral_refund_without_receiver_delay: number
  /** Receiver's x-only key, hex: the descriptor names who may claim it. */
  target: string
}

/** How long before its VHTLC's batch expires an incoming HTLC must be over, as `cassis-arkade` requires. */
export const SWEEP_MARGIN_SECS = 20 * 60

/** What the wallet knows about its operator. */
export interface ArkadeOperator {
  url: string
  /** The operator's signer key, x-only, hex. */
  serverPubkey: string
  /** The operator's unilateral exit delay: no VHTLC delay may be shorter. */
  unilateralExitDelay: bigint
  dust: bigint
  /** `ark` on mainnet, `tark` elsewhere. */
  addressPrefix: string
  checkpointTapscript: string
}

/** The operator at `url`, from its `getInfo`. */
export const operatorFromInfo = (
  url: string,
  info: Pick<ArkInfo, 'signerPubkey' | 'unilateralExitDelay' | 'dust' | 'network' | 'checkpointTapscript'>,
): ArkadeOperator => ({
  url,
  serverPubkey: info.signerPubkey.length === 66 ? info.signerPubkey.slice(2) : info.signerPubkey,
  unilateralExitDelay: info.unilateralExitDelay,
  dust: info.dust,
  addressPrefix: info.network === 'bitcoin' ? 'ark' : 'tark',
  checkpointTapscript: info.checkpointTapscript,
})

export class HtlcError extends Error {
  /** `true` when the HTLC looks right but cannot be relied on yet. */
  readonly notYet: boolean

  constructor(message: string, notYet = false) {
    super(message)
    this.name = 'HtlcError'
    this.notYet = notYet
  }
}

/** How long the receiver must wait to claim without the operator. */
const UNILATERAL_CLAIM_DELAY_SECS = 12 * 60 * 60
/** How much later the sender-alone exit opens than the receiver's claim exit. */
const UNILATERAL_REFUND_GAP_SECS = 12 * 60 * 60
/** `nLockTime` values below this are block heights. */
const MIN_TIMESTAMP_LOCKTIME = 500_000_000

const SEQUENCE_DISABLE_FLAG = 1 << 31
const SEQUENCE_TYPE_FLAG = 1 << 22
const SEQUENCE_GRANULARITY = 512

export const satsForMsat = (msat: number): number => Math.ceil(msat / 1000)

export const vhtlcPreimageHash = (paymentHash: string): Uint8Array => ripemd160(hex.decode(paymentHash))

/** Seconds-type CSV sequence of at least `secs`. */
const secondsSequence = (secs: number): number => (SEQUENCE_TYPE_FLAG | Math.ceil(secs / SEQUENCE_GRANULARITY)) >>> 0

/** A seconds-type sequence as the SDK takes it, or `undefined` for anything else. */
const sequenceTimelock = (sequence: number): RelativeTimelock | undefined => {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff) return undefined
  if ((sequence & SEQUENCE_DISABLE_FLAG) !== 0 || (sequence & SEQUENCE_TYPE_FLAG) === 0) return undefined
  return { type: 'seconds', value: BigInt((sequence & 0xffff) * SEQUENCE_GRANULARITY) }
}

/** Delay in seconds as the operator measures it (blocks count as one second each, as in `cassis-arkade`). */
const exitDelaySecs = (timelock: RelativeTimelock): number => Number(timelock.value)

export const arkadeDescriptor = (descriptor: HtlcDescriptor): ArkadeDescriptor => {
  const arkade = (descriptor as { Arkade?: ArkadeDescriptor }).Arkade
  if (!arkade || typeof arkade !== 'object') throw new HtlcError('not an arkade HTLC')
  return arkade
}

export const xOnlyTarget = (target: HtlcTarget): string => {
  const key = (target as { XOnlyPubKey?: string }).XOnlyPubKey
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) {
    throw new HtlcError('arkade HTLCs are locked to an x-only key')
  }
  return key
}

/**
 * The VHTLC of an HTLC: receiver from its target, sender and timelocks from
 * its descriptor, the operator from the wallet's own.
 */
export const vhtlcScript = (
  operator: Pick<ArkadeOperator, 'serverPubkey'>,
  paymentHash: string,
  receiver: string,
  descriptor: ArkadeDescriptor,
): VHTLC.Script => {
  const delay = (name: string, sequence: number) => {
    const timelock = sequenceTimelock(sequence)
    if (!timelock) throw new HtlcError(`${name} delay must be a relative locktime in seconds`)
    return timelock
  }
  return new VHTLC.Script({
    sender: hex.decode(descriptor.sender),
    receiver: hex.decode(receiver),
    server: hex.decode(operator.serverPubkey),
    preimageHash: vhtlcPreimageHash(paymentHash),
    refundLocktime: BigInt(descriptor.refund_locktime),
    unilateralClaimDelay: delay('unilateral claim', descriptor.unilateral_claim_delay),
    unilateralRefundDelay: delay('unilateral refund', descriptor.unilateral_refund_delay),
    unilateralRefundWithoutReceiverDelay: delay(
      'unilateral refund without receiver',
      descriptor.unilateral_refund_without_receiver_delay,
    ),
  })
}

export const vhtlcAddress = (operator: ArkadeOperator, script: VHTLC.Script): string =>
  script.address(operator.addressPrefix, hex.decode(operator.serverPubkey)).encode()

/** The descriptor of an HTLC this wallet funds from `sender` to `receiver`, refundable at `expiry`. */
export const outgoingDescriptor = (
  operator: Pick<ArkadeOperator, 'unilateralExitDelay'>,
  sender: string,
  expiry: number,
  receiver: string,
): ArkadeDescriptor => {
  if (!Number.isInteger(expiry) || expiry < MIN_TIMESTAMP_LOCKTIME || expiry > 0xffffffff) {
    throw new HtlcError(`expiry ${expiry} is not an absolute unix timestamp`)
  }
  const floor = Number(operator.unilateralExitDelay)
  const claimDelay = secondsSequence(Math.max(UNILATERAL_CLAIM_DELAY_SECS, floor))
  const claimDelaySecs = (claimDelay & 0xffff) * SEQUENCE_GRANULARITY
  return {
    sender,
    refund_locktime: expiry,
    unilateral_claim_delay: claimDelay,
    // The joint refund needs the receiver's signature, so it can open as early
    // as the claim; only the sender-alone path waits out the receiver's head start.
    unilateral_refund_delay: claimDelay,
    unilateral_refund_without_receiver_delay: secondsSequence(claimDelaySecs + UNILATERAL_REFUND_GAP_SECS),
    target: receiver,
  }
}

/** Whether `descriptor` locks its HTLC to `receiver`, as a payee checks on COMMIT. */
export const descriptorPays = (descriptor: ArkadeDescriptor, receiver: string): boolean =>
  descriptor.target === receiver

/** The operator accepts the VHTLC's timelocks and the receiver keeps its head start. */
export const checkTimelocks = (operator: Pick<ArkadeOperator, 'unilateralExitDelay'>, script: VHTLC.Script) => {
  const { options } = script
  if (options.refundLocktime < BigInt(MIN_TIMESTAMP_LOCKTIME)) {
    throw new HtlcError('refund locktime must be a unix timestamp')
  }
  const floor = Number(operator.unilateralExitDelay)
  for (const [name, delay] of [
    ['unilateral claim', options.unilateralClaimDelay],
    ['unilateral refund', options.unilateralRefundDelay],
    ['unilateral refund without receiver', options.unilateralRefundWithoutReceiverDelay],
  ] as const) {
    if (exitDelaySecs(delay) < floor) throw new HtlcError(`${name} delay is below the operator's minimum exit delay`)
  }
  if (exitDelaySecs(options.unilateralRefundWithoutReceiverDelay) <= exitDelaySecs(options.unilateralClaimDelay)) {
    throw new HtlcError("sender-only refund must open after the receiver's unilateral claim")
  }
}

export interface VhtlcVtxo {
  txid: string
  vout: number
  value: number
  /** When the VTXO's batch expires (unix seconds), when the indexer says. */
  expiresAt?: number
}

/** The single unspent VTXO at a VHTLC. */
export const unspentVtxoAt = async (indexer: IndexerProvider, script: VHTLC.Script): Promise<VhtlcVtxo> => {
  const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(script.pkScript)] })
  const unspent = (vtxos ?? []).filter(
    (vtxo) => !isVtxoSpent(vtxo) && !vtxo.isSwept && !vtxo.isUnrolled && vtxo.value > 0,
  )
  if (unspent.length === 0) throw new HtlcError('no unspent VTXO at the VHTLC address yet', true)
  if (unspent.length > 1) throw new HtlcError(`expected one VTXO at the VHTLC address, found ${unspent.length}`)
  const [{ txid, vout, value, expiresAt }] = unspent
  return {
    txid,
    vout,
    value: Number(value),
    ...(expiresAt instanceof Date && Number.isFinite(expiresAt.getTime())
      ? { expiresAt: Math.floor(expiresAt.getTime() / 1000) }
      : {}),
  }
}

const serverUnrollScript = (operator: ArkadeOperator) => {
  try {
    return CSVMultisigTapscript.decode(hex.decode(operator.checkpointTapscript))
  } catch {
    throw new HtlcError('invalid checkpointTapscript from the Arkade server')
  }
}

/** Spend the VHTLC's VTXO to `destination` through the claim leaf, revealing `preimage`. */
export const claimVhtlc = async (args: {
  operator: ArkadeOperator
  ark: Pick<RestArkProvider, 'submitTx' | 'finalizeTx'>
  identity: Identity
  script: VHTLC.Script
  vtxo: VhtlcVtxo
  preimage: Uint8Array
  destinationAddress: string
}): Promise<string> => {
  const { script, vtxo } = args
  if (hex.encode(ripemd160(sha256(args.preimage))) !== hex.encode(script.options.preimageHash)) {
    throw new HtlcError("preimage does not match the VHTLC's hash")
  }
  return signAndSubmitOffchainTx({
    identity: claimWithPreimageIdentity(args.identity, args.preimage),
    provider: args.ark,
    inputs: [{ ...vtxo, tapLeafScript: script.claim(), tapTree: script.encode() }],
    outputs: [{ script: ArkAddress.decode(args.destinationAddress).pkScript, amount: BigInt(vtxo.value) }],
    serverUnrollScript: serverUnrollScript(args.operator),
    verifyServerSignatures: { serverPubkey: script.options.server },
  })
}

/** Take an expired VHTLC back to `destination` through the sender-only refund leaf. */
export const refundVhtlc = async (args: {
  operator: ArkadeOperator
  ark: Pick<RestArkProvider, 'submitTx' | 'finalizeTx'>
  identity: Identity
  script: VHTLC.Script
  vtxo: VhtlcVtxo
  destinationAddress: string
}): Promise<string> => {
  const { script, vtxo } = args
  return signAndSubmitOffchainTx({
    identity: args.identity,
    provider: args.ark,
    inputs: [{ ...vtxo, tapLeafScript: script.refundWithoutReceiver(), tapTree: script.encode() }],
    outputs: [{ script: ArkAddress.decode(args.destinationAddress).pkScript, amount: BigInt(vtxo.value) }],
    serverUnrollScript: serverUnrollScript(args.operator),
    verifyServerSignatures: { serverPubkey: script.options.server },
  })
}

export type OutgoingState =
  | { state: 'pending' }
  | { state: 'claimed'; preimage: string }
  | { state: 'refunded' }
  /** Nothing was ever funded at the VHTLC. */
  | { state: 'unfunded' }
  /** Unilaterally exited: only an onchain spend can settle it now. */
  | { state: 'exited' }

/** One look at an HTLC this wallet funded. */
export const checkOutgoing = async (
  indexer: IndexerProvider,
  script: VHTLC.Script,
  paymentHash: string,
): Promise<OutgoingState> => {
  const fate = await readLockupFate(indexer, { swapPkScript: script.pkScript, paymentHash })
  switch (fate.fate) {
    case 'open':
      return { state: 'pending' }
    case 'claimed':
      return { state: 'claimed', preimage: hex.encode(fate.preimage) }
    case 'returned':
      return { state: 'refunded' }
    case 'exited':
      return { state: 'exited' }
    default: {
      const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(script.pkScript)] })
      return (vtxos ?? []).length === 0 ? { state: 'unfunded' } : { state: 'pending' }
    }
  }
}
