import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import * as cassis from '../../../../vendor/cassis-wasm/cassis_wasm.js'
import type { Invoice, RouteAnnouncement } from '../../../lib/cassis/wasm'
import { PayError, payWithRoute, readOffer, type PayerDeps } from '../../../lib/cassis/payer'
import { createInvoice, payeeHandler, type PayeeDeps } from '../../../lib/cassis/payee'
import { RouteFinder } from '../../../lib/cassis/routes'
import { issueTerms } from '../../../lib/cassis/invoice'
import { payments, sentPayment } from '../../../lib/cassis/store'
import type { ArkadeOperator } from '../../../lib/cassis/arkade'

// Claiming submits to the operator: only what decides the protocol runs for real.
vi.mock('../../../lib/cassis/arkade', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/cassis/arkade')>()
  return {
    ...actual,
    verifyIncoming: vi.fn(async () => ({ txid: 'ab'.repeat(32), vout: 0, value: 21 })),
    claimVhtlc: vi.fn(async () => 'claim-tx'),
  }
})

const NETWORK = 'arkade::mutinynet'
const xOnly = (byte: number) => hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(byte), true).slice(1))
const WALLET = xOnly(1)
const PAYEE = xOnly(2)
const ROUTER = xOnly(4)
const PAYEE_SECRET = new Uint8Array(32).fill(5)
const ROUTER_SECRET = new Uint8Array(32).fill(6)
const INVOICE_SECRET = new Uint8Array(32).fill(7)

const operator: ArkadeOperator = {
  url: 'https://mutinynet.arkade.sh',
  serverPubkey: xOnly(3),
  unilateralExitDelay: 512n,
  dust: 1n,
  addressPrefix: 'tark',
  checkpointTapscript: '',
  sweepMarginSecs: 20 * 60,
}

const now = () => Math.floor(Date.now() / 1000)

beforeAll(() => {
  cassis.initSync({ module: readFileSync(resolve(__dirname, '../../../../vendor/cassis-wasm/cassis_wasm_bg.wasm')) })
})

beforeEach(() => localStorage.clear())

const payeeDeps = (overrides: Partial<PayeeDeps> = {}): PayeeDeps => ({
  cassis,
  operator,
  network: NETWORK,
  identity: {} as never,
  invoiceSecret: INVOICE_SECRET,
  receiverPubkey: PAYEE,
  endpoint: {
    id: cassis.endpointId(PAYEE_SECRET),
    homeRelay: async () => 'https://relay.example/',
    signInvoice: (json) => cassis.signInvoice(PAYEE_SECRET, json),
  },
  indexer: {} as never,
  ark: {} as never,
  claimAddress: async () => 'tark1payee',
  ...overrides,
})

/** The payer's transport: requests reach the handlers of their peers. */
const transport = (peers: Record<string, (request: string) => Promise<string>>) => {
  const requests: { peer: string; request: Record<string, unknown> }[] = []
  return {
    requests,
    endpoint: {
      hopRequest: async (peer: string, _relay: string | undefined, request: string) => {
        requests.push({ peer, request: JSON.parse(request) })
        const handler = peers[peer]
        if (!handler) throw new Error(`connect to ${peer}: unreachable`)
        return handler(request)
      },
    },
  }
}

/** Runs `handler` against storage of its own, as another wallet would. */
const elsewhere = (handler: (request: string) => Promise<string>) => {
  const own: Record<string, string> = {}
  const swap = (from: Record<string, string>) => {
    const saved: Record<string, string> = {}
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!
      saved[key] = localStorage.getItem(key)!
    }
    localStorage.clear()
    for (const [key, value] of Object.entries(from)) localStorage.setItem(key, value)
    return saved
  }
  const wrapped = async (request: string) => {
    const caller = swap(own)
    try {
      return await handler(request)
    } finally {
      Object.assign(own, swap(caller))
    }
  }
  return { handler: wrapped, storage: own }
}

const payerDeps = (endpoint: PayerDeps['endpoint'], fund = vi.fn(async () => 'lock-tx')): PayerDeps => ({
  cassis,
  endpoint,
  operator,
  network: NETWORK,
  fund,
  senderPubkey: WALLET,
  sleep: async () => {},
})

describe('paying over cassis', () => {
  it('pays a wallet invoice directly and the payee claims it', async () => {
    const payee = payeeDeps()
    const invoice = await createInvoice(payee, { amountMsat: 21_000, expiresAt: now() + 600, memo: 'Two coffees' })
    expect(invoice.payee).toBe(payee.endpoint.id)
    expect(invoice.iroh_relay).toBe('https://relay.example/')

    const offer = readOffer({ cassis, network: NETWORK }, invoice)
    expect(offer).toMatchObject({ sats: 21, direct: true, routed: false })
    // The wallet that issued it cannot pay it.
    expect(() => readOffer({ cassis, network: NETWORK, ownPayee: payee.endpoint.id }, invoice)).toThrow(/pay itself/)

    const other = elsewhere(payeeHandler(payee))
    const { endpoint, requests } = transport({ [payee.endpoint.id]: other.handler })
    const fund = vi.fn(async () => 'lock-tx')
    const route = await new RouteFinder(cassis, offer.invoice, NETWORK, []).next()
    expect(route.hops).toEqual([])
    const preimage = await payWithRoute(payerDeps(endpoint, fund), offer.invoice, route, { peer: 'Café' })

    expect(hex.encode(sha256(hex.decode(preimage)))).toBe(invoice.payment_hash)
    expect(requests.map(({ request }) => Object.keys(request)[0])).toEqual(['PreparePayee', 'Commit'])
    expect(fund).toHaveBeenCalledWith(expect.objectContaining({ amount: 21 }))
    // The coins must outlive the HTLC by the sweep margin.
    const { lastingUntil } = (fund.mock.calls[0] as unknown as [{ lastingUntil: number }])[0]
    expect(lastingUntil - route.plan.expiries[0]).toBe(operator.sweepMarginSecs)

    const sent = sentPayment(invoice.payment_hash)
    expect(sent).toMatchObject({ status: 'completed', preimage, fundingTxid: 'lock-tx', peer: 'Café' })
    // The payee claimed it and recorded the payment, in its own storage.
    const received = JSON.parse(other.storage.cassis_payments)[invoice.payment_hash]
    expect(received).toMatchObject({ direction: 'received', status: 'completed', description: 'Two coffees' })
  })

  it('pays an invoice on another network through a router', async () => {
    // A payee on Liquid, as a Rust wallet issues it.
    const { metadata, preimage } = issueTerms(new Uint8Array(32).fill(9), {
      amountMsat: 50_000,
      expiresAt: now() + 600,
    })
    const liquidKey = hex.encode(secp256k1.getPublicKey(new Uint8Array(32).fill(8), true))
    const payeeId = cassis.endpointId(PAYEE_SECRET)
    const invoice = JSON.parse(
      cassis.signInvoice(
        PAYEE_SECRET,
        JSON.stringify({
          payment_hash: hex.encode(sha256(preimage)),
          amount_msat: 50_000,
          expires_at: now() + 600,
          networks: [{ network: 'liquid', target: liquidKey }],
          description: null,
          metadata,
          iroh_peer_id: payeeId,
          payee: payeeId,
        }),
      ),
    ) as Invoice
    const offer = readOffer({ cassis, network: NETWORK }, invoice)
    expect(offer).toMatchObject({ direct: false, routed: true })

    const routerId = cassis.endpointId(ROUTER_SECRET)
    const announcement: RouteAnnouncement = {
      node_pubkey: ROUTER,
      iroh_peer_id: routerId,
      iroh_relay: null,
      from: NETWORK,
      to: 'liquid',
      fee_base_msat: 1_000,
      fee_ppm: 10_000,
      incoming_delta_secs: 3_600,
      min_htlc_msat: 0,
      test_money: true,
    }
    const routed = { ...cassis, fetchAnnouncements: vi.fn(async () => JSON.stringify([announcement])) }
    const route = await new RouteFinder(routed as never, offer.invoice, NETWORK, ['wss://relay.example']).next()
    expect(route.network).toBe('liquid')
    expect(route.hops).toHaveLength(1)
    // 50 000 msat plus 1 000 base and 1% of what the hop forwards.
    expect(route.plan.amounts).toEqual([51_500, 50_000])
    expect(route.plan.expiries[0] - route.plan.expiries[1]).toBe(3_600 + 60)

    const router = vi.fn(async (request: string) => {
      const parsed = JSON.parse(request)
      if (parsed.Prepare) return JSON.stringify({ Prepared: { Ok: { network: NETWORK, target: ROUTER } } })
      if (parsed.Execute) return JSON.stringify({ Executed: { Liquid: { lockup: 'x' } } })
      if (parsed.Settle) return JSON.stringify('Settled')
      return JSON.stringify({ Error: 'unexpected' })
    })
    const payee = vi.fn(async (request: string) => {
      const parsed = JSON.parse(request)
      if (parsed.PreparePayee) return JSON.stringify({ PayeePrepared: { Ok: null } })
      if (parsed.Commit) return JSON.stringify({ Committed: hex.encode(preimage) })
      return JSON.stringify({ Error: 'unexpected' })
    })
    const { endpoint, requests } = transport({ [routerId]: router, [payeeId]: payee })
    const fund = vi.fn(async () => 'lock-tx')
    await payWithRoute(payerDeps(endpoint, fund), offer.invoice, route)

    const kinds = requests.map(
      ({ peer, request }) => `${peer === routerId ? 'router' : 'payee'}:${Object.keys(request)[0]}`,
    )
    expect(kinds.slice(0, 2).sort()).toEqual(['payee:PreparePayee', 'router:Prepare'])
    expect(kinds.slice(2)).toEqual(['router:Execute', 'payee:Commit', 'router:Settle'])
    // The first HTLC pays the router what the route costs, locked to the key it named.
    expect(fund).toHaveBeenCalledWith(expect.objectContaining({ amount: 52 }))
    const execute = requests[2].request.Execute as {
      outgoing_target: unknown
      incoming_descriptor: { Arkade: { target: string } }
    }
    expect(execute.incoming_descriptor.Arkade.target).toBe(ROUTER)
    expect(execute.outgoing_target).toEqual({ network: 'liquid', target: liquidKey })
    const commit = requests[3].request.Commit as { descriptor: unknown; network: string }
    expect(commit).toMatchObject({ network: 'liquid', descriptor: { Liquid: { lockup: 'x' } } })
    expect(sentPayment(invoice.payment_hash)).toMatchObject({
      status: 'completed',
      route: [{ node: ROUTER, to: 'liquid' }],
    })
  })

  it('reports the hop that refused PREPARE, and locks nothing', async () => {
    const payee = payeeDeps()
    const invoice = await createInvoice(payee, { amountMsat: 21_000, expiresAt: now() + 600 })
    const offer = readOffer({ cassis, network: 'arkade::signet' }, invoice)
    const routerId = cassis.endpointId(ROUTER_SECRET)
    const hop: RouteAnnouncement = {
      node_pubkey: ROUTER,
      iroh_peer_id: routerId,
      iroh_relay: null,
      from: 'arkade::signet',
      to: NETWORK,
      fee_base_msat: 0,
      fee_ppm: 0,
      incoming_delta_secs: 3_600,
      min_htlc_msat: 0,
      test_money: false,
    }
    const route = { hops: [hop], network: NETWORK, plan: { amounts: [21_000, 21_000], expiries: [0, 0] } }
    const { endpoint, requests } = transport({
      [routerId]: async (request) =>
        JSON.parse(request).Prepare
          ? JSON.stringify({ Prepared: { Err: 'no liquidity' } })
          : JSON.stringify('Discarded'),
      [payee.endpoint.id]: elsewhere(payeeHandler(payee)).handler,
    })
    const fund = vi.fn(async () => 'lock-tx')
    const paying = payWithRoute({ ...payerDeps(endpoint, fund), network: 'arkade::signet' }, offer.invoice, route)
    await expect(paying).rejects.toBeInstanceOf(PayError)
    await expect(paying).rejects.toMatchObject({ phase: 'prepare', hop: { index: 0, node: ROUTER } })
    expect(fund).not.toHaveBeenCalled()
    expect(requests.some(({ request }) => 'Discard' in request)).toBe(true)
    expect(sentPayment(invoice.payment_hash)).toMatchObject({ status: 'failed', failedHops: [{ node: ROUTER }] })
  })
})

describe('receiving over cassis', () => {
  const prepare = (invoice: Invoice, fields: Record<string, unknown> = {}) =>
    JSON.stringify({
      PreparePayee: {
        payment_hash: invoice.payment_hash,
        network: NETWORK,
        expiry: now() + 3_600,
        metadata: invoice.metadata,
        ...fields,
      },
    })

  it('expects only its own invoices, on its own network, with time to claim', async () => {
    const deps = payeeDeps()
    const handler = payeeHandler(deps)
    const invoice = await createInvoice(deps, { amountMsat: 21_000, expiresAt: now() + 600 })
    expect(JSON.parse(await handler(prepare(invoice)))).toEqual({ PayeePrepared: { Ok: null } })
    expect(JSON.parse(await handler(prepare(invoice, { network: 'liquid' })))).toEqual({
      PayeePrepared: { Err: 'this wallet is not paid on liquid' },
    })
    expect(JSON.parse(await handler(prepare(invoice, { metadata: null })))).toEqual({
      PayeePrepared: { Err: 'the payment is not expected' },
    })
    // The claim must start at least the network's margin before the HTLC expires.
    expect(JSON.parse(await handler(prepare(invoice, { expiry: now() + 60 })))).toEqual({
      PayeePrepared: { Err: 'HTLC expires too soon to claim it' },
    })
    expect(JSON.parse(await handler(JSON.stringify({ Prepare: {} })))).toEqual({
      Error: 'this wallet does not route payments',
    })
  })

  it('claims on COMMIT, records the payment with the payer note, and answers again with the preimage', async () => {
    const onClaimed = vi.fn()
    const deps = payeeDeps({ onClaimed })
    const handler = payeeHandler(deps)
    const invoice = await createInvoice(deps, { amountMsat: 21_000, expiresAt: now() + 600, note: 'thanks!' })
    const commit = JSON.stringify({
      Commit: {
        payment_hash: invoice.payment_hash,
        network: NETWORK,
        expiry: now() + 3_600,
        metadata: invoice.metadata,
        descriptor: {
          Arkade: {
            sender: WALLET,
            refund_locktime: now() + 3_600,
            unilateral_claim_delay: 0x400055,
            unilateral_refund_delay: 0x400055,
            unilateral_refund_without_receiver_delay: 0x4000aa,
            target: PAYEE,
          },
        },
      },
    })
    const answer = JSON.parse(await handler(commit)) as { Committed: string }
    expect(hex.encode(sha256(hex.decode(answer.Committed)))).toBe(invoice.payment_hash)
    expect(payments.get(invoice.payment_hash)).toMatchObject({
      direction: 'received',
      status: 'completed',
      claimTxid: 'claim-tx',
      note: 'thanks!',
    })
    expect(onClaimed).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await handler(commit))).toEqual(answer)
  })
})
