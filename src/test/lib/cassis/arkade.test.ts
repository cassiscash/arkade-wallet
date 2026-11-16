// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { hex } from '@scure/base'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import {
  HtlcError,
  arkadeDescriptor,
  checkTimelocks,
  outgoingDescriptor,
  satsForMsat,
  vhtlcScript,
  xOnlyTarget,
} from '../../../lib/cassis/arkade'

// The same keys and values as `vhtlc_golden_vector` in cassis-arkade: secret
// keys [1; 32], [2; 32] and [3; 32], payment hash [0x11; 32].
const xOnly = (byte: number) => hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(byte), true).slice(1))
const SENDER = xOnly(1)
const RECEIVER = xOnly(2)
const SERVER = xOnly(3)
const PAYMENT_HASH = '11'.repeat(32)
const GOLDEN_SCRIPT_PUBKEY = '5120bec74228e3b7b5094571c4d5b1a528a91f55e45a852c3e7991b5190fc5418883'

describe('cassis arkade VHTLCs', () => {
  it('derives the keys of the Rust vector', () => {
    expect(SENDER).toBe('1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f')
    expect(RECEIVER).toBe('4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766')
    expect(SERVER).toBe('531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337')
  })

  it('builds the descriptor cassis-arkade builds for an outgoing HTLC', () => {
    const descriptor = outgoingDescriptor({ unilateralExitDelay: 512n }, SENDER, 1_800_000_000, RECEIVER)
    expect(descriptor).toEqual({
      sender: SENDER,
      refund_locktime: 1_800_000_000,
      unilateral_claim_delay: 0x400055,
      unilateral_refund_delay: 0x400055,
      unilateral_refund_without_receiver_delay: 0x4000aa,
      target: RECEIVER,
    })
  })

  it('builds the golden VHTLC from that descriptor', () => {
    const descriptor = outgoingDescriptor({ unilateralExitDelay: 512n }, SENDER, 1_800_000_000, RECEIVER)
    const script = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, RECEIVER, descriptor)
    expect(hex.encode(script.pkScript)).toBe(GOLDEN_SCRIPT_PUBKEY)
  })

  it('floors every delay at the operator exit delay', () => {
    const descriptor = outgoingDescriptor({ unilateralExitDelay: 86_400n }, SENDER, 1_800_000_000, RECEIVER)
    expect(descriptor.unilateral_claim_delay).toBe(0x400000 | Math.ceil(86_400 / 512))
    const script = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, RECEIVER, descriptor)
    expect(() => checkTimelocks({ unilateralExitDelay: 86_400n }, script)).not.toThrow()
  })

  it('rejects timelocks the operator or the receiver would not accept', () => {
    const descriptor = outgoingDescriptor({ unilateralExitDelay: 512n }, SENDER, 1_800_000_000, RECEIVER)
    const script = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, RECEIVER, descriptor)
    expect(() => checkTimelocks({ unilateralExitDelay: 100_000n }, script)).toThrow(/minimum exit delay/)

    const noHeadStart = { ...descriptor, unilateral_refund_without_receiver_delay: descriptor.unilateral_claim_delay }
    const unfair = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, RECEIVER, noHeadStart)
    expect(() => checkTimelocks({ unilateralExitDelay: 512n }, unfair)).toThrow(/head start|after the receiver/)

    // Block-based CSVs: the type flag is missing.
    expect(() =>
      vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, RECEIVER, { ...descriptor, unilateral_claim_delay: 144 }),
    ).toThrow(HtlcError)
    expect(() => outgoingDescriptor({ unilateralExitDelay: 512n }, SENDER, 840_000, RECEIVER)).toThrow(/unix timestamp/)
  })

  it('reads descriptors and targets off the wire', () => {
    const descriptor = outgoingDescriptor({ unilateralExitDelay: 512n }, SENDER, 1_800_000_000, RECEIVER)
    expect(arkadeDescriptor({ Arkade: descriptor })).toEqual(descriptor)
    expect(() => arkadeDescriptor({ Cashu: { proofs_b64: [] } })).toThrow(/not an arkade HTLC/)
    expect(xOnlyTarget({ XOnlyPubKey: RECEIVER })).toBe(RECEIVER)
    expect(() => xOnlyTarget({ LightningInvoice: 'lnbc1' })).toThrow(/x-only/)
  })

  it('rounds msat up to whole sats, as cassis-core does', () => {
    expect(satsForMsat(1)).toBe(1)
    expect(satsForMsat(1000)).toBe(1)
    expect(satsForMsat(1001)).toBe(2)
  })
})
