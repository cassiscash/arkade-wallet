// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { hex } from '@scure/base'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import {
  FAST_CHAIN_SWEEP_MARGIN_SECS,
  HtlcError,
  SWEEP_MARGIN_SECS,
  arkadeDescriptor,
  checkTimelocks,
  outgoingDescriptor,
  satsForMsat,
  sweepMarginSecs,
  verifyIncoming,
  vhtlcScript,
  xOnlyTarget,
} from '../../../lib/cassis/arkade'

// The same keys and values as `vhtlc_golden_vector` in cassis-arkade v0.7.0:
// secret keys [1; 32], [2; 32] and [3; 32], payment hash [0x11; 32].
const xOnly = (byte: number) => hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(byte), true).slice(1))
const SENDER = xOnly(1)
const RECEIVER = xOnly(2)
const SERVER = xOnly(3)
const PAYMENT_HASH = '11'.repeat(32)
const GOLDEN_SCRIPT_PUBKEY = '5120bec74228e3b7b5094571c4d5b1a528a91f55e45a852c3e7991b5190fc5418883'

const golden = () => outgoingDescriptor({ unilateralExitDelay: 512n }, SENDER, 1_800_000_000, RECEIVER)

describe('cassis arkade VHTLCs', () => {
  it('derives the keys of the Rust vector', () => {
    expect(SENDER).toBe('1b84c5567b126440995d3ed5aaba0565d71e1834604819ff9c17f5e9d5dd078f')
    expect(RECEIVER).toBe('4d4b6cd1361032ca9bd2aeb9d900aa4d45d9ead80ac9423374c451a7254d0766')
    expect(SERVER).toBe('531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337')
  })

  it('builds the descriptor cassis-arkade builds for an outgoing HTLC', () => {
    expect(golden()).toEqual({
      sender: SENDER,
      refund_locktime: 1_800_000_000,
      unilateral_claim_delay: 0x400055,
      unilateral_refund_delay: 0x400055,
      unilateral_refund_without_receiver_delay: 0x4000aa,
      target: RECEIVER,
    })
  })

  it('builds the golden VHTLC from that descriptor, receiver from its target', () => {
    const script = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, golden())
    expect(hex.encode(script.pkScript)).toBe(GOLDEN_SCRIPT_PUBKEY)
  })

  it('floors every delay at the operator exit delay', () => {
    const descriptor = outgoingDescriptor({ unilateralExitDelay: 86_400n }, SENDER, 1_800_000_000, RECEIVER)
    expect(descriptor.unilateral_claim_delay).toBe(0x400000 | Math.ceil(86_400 / 512))
    const script = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, descriptor)
    expect(() => checkTimelocks({ unilateralExitDelay: 86_400n }, script)).not.toThrow()
  })

  it('rejects timelocks the operator or the receiver would not accept', () => {
    const descriptor = golden()
    const script = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, descriptor)
    expect(() => checkTimelocks({ unilateralExitDelay: 100_000n }, script)).toThrow(/minimum exit delay/)

    const noHeadStart = { ...descriptor, unilateral_refund_without_receiver_delay: descriptor.unilateral_claim_delay }
    const unfair = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, noHeadStart)
    expect(() => checkTimelocks({ unilateralExitDelay: 512n }, unfair)).toThrow(/after the receiver/)

    // Block-based CSVs: the type flag is missing.
    expect(() => vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, { ...descriptor, unilateral_claim_delay: 144 })).toThrow(
      HtlcError,
    )
    expect(() => outgoingDescriptor({ unilateralExitDelay: 512n }, SENDER, 840_000, RECEIVER)).toThrow(/unix timestamp/)
  })

  it('reads descriptors and targets off the wire', () => {
    const descriptor = golden()
    expect(arkadeDescriptor({ Arkade: descriptor })).toEqual(descriptor)
    expect(() => arkadeDescriptor({ Cashu: { proofs_b64: [] } })).toThrow(/not an arkade HTLC/)
    expect(xOnlyTarget(RECEIVER)).toBe(RECEIVER)
    expect(() => xOnlyTarget('lnbc1')).toThrow(/x-only/)
  })

  it('rounds msat up to whole sats, as cassis-core does', () => {
    expect(satsForMsat(1)).toBe(1)
    expect(satsForMsat(1000)).toBe(1)
    expect(satsForMsat(1001)).toBe(2)
  })

  it('keeps 3 hours between an HTLC and its batch, 20 minutes on fast chains', () => {
    expect(sweepMarginSecs('bitcoin', 'https://arkade.computer')).toBe(SWEEP_MARGIN_SECS)
    expect(sweepMarginSecs('signet', 'https://signet.arkade.sh')).toBe(SWEEP_MARGIN_SECS)
    expect(sweepMarginSecs('mutinynet', 'https://mutinynet.arkade.sh/')).toBe(FAST_CHAIN_SWEEP_MARGIN_SECS)
    expect(sweepMarginSecs('regtest', 'http://localhost:7070')).toBe(FAST_CHAIN_SWEEP_MARGIN_SECS)
  })

  describe('verifying an incoming HTLC', () => {
    const script = vhtlcScript({ serverPubkey: SERVER }, PAYMENT_HASH, golden())
    const operator = { unilateralExitDelay: 512n, sweepMarginSecs: SWEEP_MARGIN_SECS }
    const indexer = (vtxos: { value: number; expiresAt?: Date }[]) =>
      ({
        getVtxos: async () => ({
          vtxos: vtxos.map((vtxo, i) => ({ txid: 'ab'.repeat(32), vout: i, isSpent: false, ...vtxo })),
        }),
      }) as never

    it('takes the largest output whose batch outlives the HTLC by the margin', async () => {
      const lasting = new Date((1_799_999_000 + SWEEP_MARGIN_SECS + 1000) * 1000)
      const vtxo = await verifyIncoming({
        operator,
        indexer: indexer([
          { value: 500, expiresAt: lasting },
          { value: 2_000, expiresAt: lasting },
        ]),
        script,
        amountMsat: 1_500_000,
        expiry: 1_799_999_000,
      })
      expect(vtxo.value).toBe(2_000)
      expect(vtxo.vout).toBe(1)
    })

    it('refuses what is worth too little, expires too soon or is not there yet', async () => {
      const args = { operator, script, expiry: 1_799_999_000 }
      const soon = new Date((1_799_999_000 + SWEEP_MARGIN_SECS - 1) * 1000)
      await expect(verifyIncoming({ ...args, indexer: indexer([{ value: 1 }]), amountMsat: 2_000 })).rejects.toThrow(
        /worth less/,
      )
      await expect(
        verifyIncoming({ ...args, indexer: indexer([{ value: 10, expiresAt: soon }]), amountMsat: 1_000 }),
      ).rejects.toThrow(/batch expires/)
      const missing = verifyIncoming({ ...args, indexer: indexer([]), amountMsat: 1_000 })
      await expect(missing).rejects.toMatchObject({ notYet: true })
      // The refund must not open before the HTLC's expiry.
      await expect(
        verifyIncoming({ ...args, expiry: 1_800_000_001, indexer: indexer([{ value: 10 }]), amountMsat: 1_000 }),
      ).rejects.toThrow(/before the expiry/)
    })
  })
})
