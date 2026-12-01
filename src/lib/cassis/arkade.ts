/**
 * Cassis HTLCs on Arkade: VHTLCs, built exactly as the `cassis-arkade` adapter
 * of cassis v0.7.0 builds them, so routers, Rust wallets and this wallet agree
 * on every address.
 *
 * - The VHTLC is `VHTLC.Script` (the six-leaf V1 script `ark-rs` builds), its
 *   preimage hash `RIPEMD160(payment_hash)`, i.e. HASH160 of the preimage.
 * - The operator rejects block-based timelocks, so every timelock is in
 *   seconds: the refund CLTV is the HTLC expiry (a unix timestamp, held
 *   against the chain's median time past), and the CSV delays are seconds-type
 *   sequences, which travel in the descriptor as their consensus encoding.
 * - The receiver claims with the preimage in the `condition` PSBT field, which
 *   is also where the sender reads it back from.
 * - VTXOs expire with their batch: an HTLC must be over `sweepMarginSecs`
 *   before its VHTLC's batch expires. Receivers check it, and senders lock
 *   only coins whose batch outlives it.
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
  type Identity,
  type IndexerProvider,
  type RelativeTimelock,
  type RestArkProvider,
} from '@arkade-os/sdk'
import { readLockupFate } from '@arkade-os/swap/protocol'
import { hex } from '@scure/base'
import { ripemd160 } from '@noble/hashes/legacy.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { ArkadeDescriptor, HtlcDescriptor } from './wasm'

export type { ArkadeDescriptor }

/** How long before its VHTLC's batch expires an HTLC must be over, on chains with 10-minute blocks. */
export const SWEEP_MARGIN_SECS = 3 * 60 * 60
/** The same on chains with blocks every few seconds (mutinynet, regtest), whose operators keep batches for hours. */
export const FAST_CHAIN_SWEEP_MARGIN_SECS = 20 * 60

const MUTINYNET_OPERATOR = 'https://mutinynet.arkade.sh'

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
  /** See `SWEEP_MARGIN_SECS`; both sides of an HTLC derive it alike, from the operator they share. */
  sweepMarginSecs: number
}

export interface OperatorInfo {
  signerPubkey: string
  unilateralExitDelay: bigint
  dust: bigint
  network: string
  checkpointTapscript: string
}

export const sweepMarginSecs = (network: string, url: string): number =>
  network === 'regtest' || url.replace(/\/+$/, '').toLowerCase() === MUTINYNET_OPERATOR
    ? FAST_CHAIN_SWEEP_MARGIN_SECS
    : SWEEP_MARGIN_SECS

/** The operator at `url`, from its `getInfo`. */
export const operatorFromInfo = (url: string, info: OperatorInfo): ArkadeOperator => ({
  url,
  serverPubkey: info.signerPubkey.length === 66 ? info.signerPubkey.slice(2) : info.signerPubkey,
  unilateralExitDelay: info.unilateralExitDelay,
  dust: info.dust,
  addressPrefix: info.network === 'bitcoin' ? 'ark' : 'tark',
  checkpointTapscript: info.checkpointTapscript,
  sweepMarginSecs: sweepMarginSecs(info.network, url),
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

/** The x-only key an Arkade target (an invoice's or a PREPARE answer's) locks to. */
export const xOnlyTarget = (target: string): string => {
  if (typeof target !== 'string' || !/^[0-9a-f]{64}$/.test(target)) {
    throw new HtlcError('arkade HTLCs are locked to an x-only key')
  }
  return target
}

/**
 * The VHTLC of an HTLC: receiver and sender and timelocks from its
 * descriptor, the operator from the wallet's own.
 */
export const vhtlcScript = (
  operator: Pick<ArkadeOperator, 'serverPubkey'>,
  paymentHash: string,
  descriptor: ArkadeDescriptor,
): VHTLC.Script => {
  const delay = (name: string, sequence: number) => {
    const timelock = sequenceTimelock(sequence)
    if (!timelock) throw new HtlcError(`${name} delay must be a relative locktime in seconds`)
    return timelock
  }
  return new VHTLC.Script({
    sender: hex.decode(descriptor.sender),
    receiver: hex.decode(xOnlyTarget(descriptor.target)),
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
    target: xOnlyTarget(receiver),
  }
}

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

/** The unspent VTXOs at a VHTLC, largest first: anyone can send to its address. */
export const unspentVtxosAt = async (indexer: IndexerProvider, script: VHTLC.Script): Promise<VhtlcVtxo[]> => {
  const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(script.pkScript)] })
  return (vtxos ?? [])
    .filter((vtxo) => !isVtxoSpent(vtxo) && !vtxo.isSwept && !vtxo.isUnrolled && vtxo.value > 0)
    .map(({ txid, vout, value, expiresAt }) => ({
      txid,
      vout,
      value: Number(value),
      ...(expiresAt instanceof Date && Number.isFinite(expiresAt.getTime())
        ? { expiresAt: Math.floor(expiresAt.getTime() / 1000) }
        : {}),
    }))
    .sort((a, b) => b.value - a.value)
}

/** The VTXO a claim takes: the largest at the VHTLC. */
export const claimableVtxoAt = async (indexer: IndexerProvider, script: VHTLC.Script): Promise<VhtlcVtxo> => {
  const [largest] = await unspentVtxosAt(indexer, script)
  if (!largest) throw new HtlcError('no unspent VTXO at the VHTLC address yet', true)
  return largest
}

/**
 * What a receiver checks of an HTLC before claiming it, as `verify_htlc` in
 * `cassis-arkade` does: timelocks the operator accepts, a refund that opens no
 * earlier than the expiry, enough value, and a batch that outlives the HTLC.
 */
export const verifyIncoming = async (args: {
  operator: Pick<ArkadeOperator, 'unilateralExitDelay' | 'sweepMarginSecs'>
  indexer: IndexerProvider
  script: VHTLC.Script
  amountMsat: number
  expiry: number
}): Promise<VhtlcVtxo> => {
  const { operator, script } = args
  checkTimelocks(operator, script)
  if (script.options.refundLocktime < BigInt(args.expiry)) throw new HtlcError('refund opens before the expiry')
  const vtxo = await claimableVtxoAt(args.indexer, script)
  if (vtxo.value < satsForMsat(args.amountMsat)) throw new HtlcError('VHTLC is worth less than the HTLC')
  const margin = operator.sweepMarginSecs
  if (vtxo.expiresAt !== undefined && vtxo.expiresAt < args.expiry + margin) {
    throw new HtlcError(`VHTLC's batch expires at ${vtxo.expiresAt}, less than ${margin}s after the HTLC`)
  }
  return vtxo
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

/**
 * Take an expired VHTLC back to `destination` through the sender-only refund
 * leaf: every output at its address, since anyone can send there. The operator
 * refuses until the chain's median time past is past the refund locktime, which
 * trails the wall clock by about an hour; callers retry. Returns the refund
 * transactions, none when nothing was left.
 */
export const refundVhtlc = async (args: {
  operator: ArkadeOperator
  ark: Pick<RestArkProvider, 'submitTx' | 'finalizeTx'>
  indexer: IndexerProvider
  identity: Identity
  script: VHTLC.Script
  destinationAddress: string
}): Promise<string[]> => {
  const { script } = args
  const txids: string[] = []
  for (const vtxo of await unspentVtxosAt(args.indexer, script)) {
    txids.push(
      await signAndSubmitOffchainTx({
        identity: args.identity,
        provider: args.ark,
        inputs: [{ ...vtxo, tapLeafScript: script.refundWithoutReceiver(), tapTree: script.encode() }],
        outputs: [{ script: ArkAddress.decode(args.destinationAddress).pkScript, amount: BigInt(vtxo.value) }],
        serverUnrollScript: serverUnrollScript(args.operator),
        verifyServerSignatures: { serverPubkey: script.options.server },
      }),
    )
  }
  return txids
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
      // Refunded once nothing is left to take back, so a refund that stopped halfway is retried.
      return (await unspentVtxosAt(indexer, script)).length === 0 ? { state: 'refunded' } : { state: 'pending' }
    case 'exited':
      return { state: 'exited' }
    default: {
      const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(script.pkScript)] })
      return (vtxos ?? []).length === 0 ? { state: 'unfunded' } : { state: 'pending' }
    }
  }
}
