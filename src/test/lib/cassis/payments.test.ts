// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { SingleKey } from '@arkade-os/sdk'

const unspentVtxoAt = vi.hoisted(() => vi.fn())
const claimVhtlc = vi.hoisted(() => vi.fn())
const checkOutgoing = vi.hoisted(() => vi.fn())
const refundVhtlc = vi.hoisted(() => vi.fn())

// Only the calls that reach the operator are stubbed; scripts, descriptors and
// timelock checks stay real.
vi.mock('../../../lib/cassis/arkade', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/cassis/arkade')>()),
  unspentVtxoAt,
  claimVhtlc,
  checkOutgoing,
  refundVhtlc,
}))

import { outgoingDescriptor, vhtlcAddress, vhtlcScript, type ArkadeOperator } from '../../../lib/cassis/arkade'
import { InvoiceNotPayable, payInvoice, preparePayment, type PayerDeps } from '../../../lib/cassis/payer'
import { createInvoice, payeeHandler, type PayeeDeps } from '../../../lib/cassis/payee'
import { settleOnce } from '../../../lib/cassis/settle'
import { invoicePreimage, irohSecret } from '../../../lib/cassis/keys'
import { invoices, payments } from '../../../lib/cassis/store'
import type { Invoice } from '../../../lib/cassis/wasm'

const memoryStorage = (): Storage => {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  }
}

const NOW = 1_800_000_000
const SERVER = '531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe337'
const operator: ArkadeOperator = {
  url: 'http://localhost:7070',
  serverPubkey: SERVER,
  unilateralExitDelay: 512n,
  dust: 330n,
  addressPrefix: 'tark',
  checkpointTapscript: '',
}
const cassis = {
  parseInvoice: (raw: string) => raw,
  defaultIncomingDelta: () => 1200,
}

const payer = SingleKey.fromPrivateKey(new Uint8Array(32).fill(7))
const payee = SingleKey.fromPrivateKey(new Uint8Array(32).fill(9))
const xOnly = async (key: SingleKey) => hex.encode(await key.xOnlyPublicKey())

const invoiceFor = (preimage: Uint8Array, receiver: string, overrides: Partial<Invoice> = {}): Invoice => ({
  payment_hash: hex.encode(sha256(preimage)),
  amount_msat: 5_000_000,
  payee: 'payee-endpoint',
  payee_signature: 'aa'.repeat(64),
  expires_at: NOW + 3600,
  networks: [{ network: 'arkade::localhost:7070', target: { XOnlyPubKey: receiver }, incoming_delta_secs: 1200 }],
  description: 'Pepperoni',
  iroh_peer_id: 'payee-endpoint',
  ...overrides,
})

const payerDeps = async (responses: unknown[]): Promise<PayerDeps & { send: ReturnType<typeof vi.fn> }> => {
  const send = vi.fn(async () => 'funding-txid')
  return {
    cassis,
    operator,
    endpoint: {
      hopRequest: vi.fn(async () => {
        const next = responses.shift()
        if (next instanceof Error) throw next
        return JSON.stringify(next)
      }),
    } as unknown as PayerDeps['endpoint'],
    wallet: { send },
    senderPubkey: await xOnly(payer),
    now: () => NOW,
    sleep: async () => {},
    send,
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  vi.clearAllMocks()
})

describe('cassis payer', () => {
  it('refuses invoices it cannot pay before funding anything', () => {
    const preimage = new Uint8Array(32).fill(1)
    const receiver = SERVER
    const raw = (invoice: Invoice) => JSON.stringify(invoice)
    expect(() =>
      preparePayment(
        { cassis, operator, now: () => NOW },
        raw(invoiceFor(preimage, receiver, { networks: [{ network: 'liquid', target: { PubKey: '02' + receiver } }] })),
      ),
    ).toThrow(InvoiceNotPayable)
    expect(() =>
      preparePayment(
        { cassis, operator, now: () => NOW },
        raw(invoiceFor(preimage, receiver, { amount_msat: 100_000 })),
      ),
    ).toThrow(/dust/)
    expect(() =>
      preparePayment(
        { cassis, operator, now: () => NOW },
        raw(invoiceFor(preimage, receiver, { iroh_peer_id: undefined })),
      ),
    ).toThrow(/endpoint/)
    const ok = preparePayment({ cassis, operator, now: () => NOW }, raw(invoiceFor(preimage, receiver)))
    expect(ok).toMatchObject({ network: 'arkade::localhost:7070', sats: 5000 })
  })

  it('funds the VHTLC cassis would build, then COMMITs until the payee claims', async () => {
    const preimage = new Uint8Array(32).fill(1)
    const receiver = await xOnly(payee)
    const invoice = invoiceFor(preimage, receiver)
    const deps = await payerDeps([{ PayeePrepared: { Ok: null } }, 'Pending', { Committed: hex.encode(preimage) }])
    const payable = preparePayment(deps, JSON.stringify(invoice))

    await expect(payInvoice(deps, payable)).resolves.toBe(hex.encode(preimage))

    const expiry = NOW + 1200 + 60
    const descriptor = outgoingDescriptor(operator, deps.senderPubkey, expiry, receiver)
    const address = vhtlcAddress(operator, vhtlcScript(operator, invoice.payment_hash, receiver, descriptor))
    expect(deps.send).toHaveBeenCalledWith({ address, amount: 5000 })
    const [prepare, commit] = vi.mocked(deps.endpoint.hopRequest).mock.calls.map((call) => JSON.parse(call[2]))
    expect(prepare).toEqual({
      PreparePayee: {
        payment_hash: invoice.payment_hash,
        network: 'arkade::localhost:7070',
        expiry,
      },
    })
    expect(commit).toEqual({
      Commit: {
        payment_hash: invoice.payment_hash,
        network: 'arkade::localhost:7070',
        expiry,
        descriptor: { Arkade: descriptor },
      },
    })
    expect(payments.get(invoice.payment_hash)).toMatchObject({
      status: 'completed',
      preimage: hex.encode(preimage),
      fundingTxid: 'funding-txid',
    })
  })

  it('refuses an invoice the payee will not take before funding anything', async () => {
    const preimage = new Uint8Array(32).fill(4)
    const receiver = await xOnly(payee)
    const invoice = invoiceFor(preimage, receiver)
    const refused = await payerDeps([{ PayeePrepared: { Err: 'unknown invoice' } }])
    await expect(payInvoice(refused, preparePayment(refused, JSON.stringify(invoice)))).rejects.toThrow(
      /payee refused.*unknown invoice/,
    )
    expect(refused.send).not.toHaveBeenCalled()
    expect(payments.get(invoice.payment_hash)).toBeUndefined()

    const unreachable = await payerDeps([new Error('connect timed out')])
    await expect(payInvoice(unreachable, preparePayment(unreachable, JSON.stringify(invoice)))).rejects.toThrow(
      /could not be reached/,
    )
    expect(unreachable.send).not.toHaveBeenCalled()
  })

  it('keeps a funded payment pending when the payee refuses, and refunds it after expiry', async () => {
    const preimage = new Uint8Array(32).fill(2)
    const receiver = await xOnly(payee)
    const invoice = invoiceFor(preimage, receiver)
    const deps = await payerDeps([{ PayeePrepared: { Ok: null } }, { Error: 'unknown invoice' }])
    await expect(payInvoice(deps, preparePayment(deps, JSON.stringify(invoice)))).rejects.toThrow(/unknown invoice/)
    const record = payments.get(invoice.payment_hash)!
    expect(record.status).toBe('pending')

    // A second attempt must not lock more money while the first is unsettled.
    await expect(payInvoice(deps, preparePayment(deps, JSON.stringify(invoice)))).rejects.toThrow(InvoiceNotPayable)

    checkOutgoing.mockResolvedValue({ state: 'pending' })
    unspentVtxoAt.mockResolvedValue({ txid: 'aa'.repeat(32), vout: 0, value: 5000 })
    refundVhtlc.mockResolvedValue('refund-txid')
    const settleDeps = {
      operator,
      identity: payer,
      indexer: {} as never,
      ark: {} as never,
      refundAddress: async () => 'tark1refund',
    }
    // Before expiry nothing happens.
    await settleOnce({ ...settleDeps, now: () => NOW + 60 })
    expect(refundVhtlc).not.toHaveBeenCalled()
    const outcome = await settleOnce({ ...settleDeps, now: () => record.expiry + 3600 })
    expect(refundVhtlc).toHaveBeenCalledOnce()
    expect(outcome.refunded).toHaveLength(1)
    expect(payments.get(invoice.payment_hash)).toMatchObject({ status: 'refunded', refundTxid: 'refund-txid' })
  })

  it('learns a claim from the chain when the payee answered nothing', async () => {
    const preimage = new Uint8Array(32).fill(3)
    const receiver = await xOnly(payee)
    const invoice = invoiceFor(preimage, receiver)
    const deps = await payerDeps([{ PayeePrepared: { Ok: null } }, new Error('connect timed out')])
    await expect(payInvoice(deps, preparePayment(deps, JSON.stringify(invoice)))).rejects.toThrow(
      /could not be reached/,
    )
    checkOutgoing.mockResolvedValue({ state: 'claimed', preimage: hex.encode(preimage) })
    await settleOnce({
      operator,
      identity: payer,
      indexer: {} as never,
      ark: {} as never,
      refundAddress: async () => '',
      now: () => NOW,
    })
    expect(payments.get(invoice.payment_hash)).toMatchObject({ status: 'completed', preimage: hex.encode(preimage) })
  })
})

describe('cassis payee', () => {
  const payeeDeps = async (): Promise<PayeeDeps> => ({
    cassis,
    operator,
    networkId: 'arkade::localhost:7070',
    identity: payee,
    receiverPubkey: await xOnly(payee),
    endpoint: {
      id: 'payee-endpoint',
      homeRelay: async () => 'https://relay.example.com./',
      signInvoice: (json: string) => {
        const invoice = JSON.parse(json) as Invoice
        return JSON.stringify({ ...invoice, payee_signature: 'bb'.repeat(64) })
      },
    },
    indexer: {} as never,
    ark: {} as never,
    claimAddress: async () => 'tark1claim',
    now: () => NOW,
    sleep: async () => {},
  })

  it('derives secrets from the wallet key, never storing them', async () => {
    expect(hex.encode(await irohSecret(payee))).toBe(hex.encode(await irohSecret(payee)))
    expect(hex.encode(await irohSecret(payee))).not.toBe(hex.encode(await irohSecret(payer)))
    const deps = await payeeDeps()
    const invoice = await createInvoice(deps, { amountMsat: 2_000_000, description: 'Refund', expiresAt: NOW + 900 })
    const record = invoices.get(invoice.payment_hash)!
    expect(JSON.stringify(record)).not.toContain(hex.encode(await invoicePreimage(payee, record.nonce)))
    expect(hex.encode(sha256(await invoicePreimage(payee, record.nonce)))).toBe(invoice.payment_hash)
    expect(invoice).toMatchObject({
      amount_msat: 2_000_000,
      payee: 'payee-endpoint',
      payee_signature: 'bb'.repeat(64),
      networks: [
        { network: 'arkade::localhost:7070', target: { XOnlyPubKey: deps.receiverPubkey }, incoming_delta_secs: 1200 },
      ],
      iroh_peer_id: 'payee-endpoint',
      iroh_relay: 'https://relay.example.com./',
    })
  })

  it('claims the VHTLC a payer funded on COMMIT and answers with the preimage', async () => {
    const deps = await payeeDeps()
    const invoice = await createInvoice(deps, { amountMsat: 2_000_000, expiresAt: NOW + 900 })
    const sender = await xOnly(payer)
    const expiry = NOW + 1260
    const descriptor = outgoingDescriptor(operator, sender, expiry, deps.receiverPubkey)
    unspentVtxoAt.mockResolvedValue({ txid: 'bb'.repeat(32), vout: 1, value: 2000 })
    claimVhtlc.mockResolvedValue('claim-txid')
    const handle = payeeHandler(deps)
    const commit = JSON.stringify({
      Commit: {
        payment_hash: invoice.payment_hash,
        network: 'arkade::localhost:7070',
        expiry,
        descriptor: { Arkade: descriptor },
      },
    })
    const response = JSON.parse(await handle(commit))
    const record = invoices.get(invoice.payment_hash)!
    expect(response).toEqual({ Committed: hex.encode(await invoicePreimage(payee, record.nonce)) })
    expect(record).toMatchObject({ status: 'claimed', claimTxid: 'claim-txid' })
    const [{ script, destinationAddress }] = claimVhtlc.mock.calls[0]
    expect(destinationAddress).toBe('tark1claim')
    expect(hex.encode(script.pkScript)).toBe(
      hex.encode(vhtlcScript(operator, invoice.payment_hash, deps.receiverPubkey, descriptor).pkScript),
    )
  })

  it('refuses HTLCs that would let the payer take the money back first', async () => {
    const deps = await payeeDeps()
    const invoice = await createInvoice(deps, { amountMsat: 2_000_000, expiresAt: NOW + 900 })
    const descriptor = outgoingDescriptor(operator, await xOnly(payer), NOW + 1260, deps.receiverPubkey)
    const handle = payeeHandler(deps)
    const commit = (expiry: number, overrides = {}) =>
      JSON.stringify({
        Commit: {
          payment_hash: invoice.payment_hash,
          network: 'arkade::localhost:7070',
          expiry,
          descriptor: { Arkade: { ...descriptor, ...overrides } },
        },
      })
    expect(JSON.parse(await handle(commit(NOW + 600)))).toEqual({ Error: 'HTLC expires too soon to claim it' })
    expect(JSON.parse(await handle(commit(NOW + 1260, { refund_locktime: NOW + 1000 })))).toEqual({
      Error: 'refund opens before the expiry',
    })
    expect(JSON.parse(await handle(commit(NOW + 1260, { target: SERVER })))).toEqual({
      Error: 'the HTLC does not pay this invoice',
    })
    unspentVtxoAt.mockResolvedValue({ txid: 'cc'.repeat(32), vout: 0, value: 2000, expiresAt: NOW + 1800 })
    expect(JSON.parse(await handle(commit(NOW + 1260)))).toEqual({
      Error: `VHTLC's batch expires at ${NOW + 1800}, less than 1200s after the HTLC`,
    })
    unspentVtxoAt.mockResolvedValue({ txid: 'cc'.repeat(32), vout: 0, value: 1999 })
    expect(JSON.parse(await handle(commit(NOW + 1260)))).toEqual({ Error: 'VHTLC is worth less than the invoice' })
    expect(claimVhtlc).not.toHaveBeenCalled()
    expect(JSON.parse(await handle(JSON.stringify({ Prepare: {} })))).toEqual({
      Error: 'this wallet does not route payments',
    })
  })

  it('vets PREPARE_PAYEE before the payer funds anything', async () => {
    const deps = await payeeDeps()
    const invoice = await createInvoice(deps, { amountMsat: 2_000_000, expiresAt: NOW + 900 })
    const handle = payeeHandler(deps)
    const prepare = (overrides = {}) =>
      handle(
        JSON.stringify({
          PreparePayee: {
            payment_hash: invoice.payment_hash,
            network: 'arkade::localhost:7070',
            expiry: NOW + 1260,
            ...overrides,
          },
        }),
      )
    expect(JSON.parse(await prepare())).toEqual({ PayeePrepared: { Ok: null } })
    expect(JSON.parse(await prepare({ expiry: NOW + 600 }))).toEqual({
      PayeePrepared: { Err: 'HTLC expires too soon to claim it' },
    })
    expect(JSON.parse(await prepare({ network: 'liquid' }))).toEqual({
      PayeePrepared: { Err: 'invoice is not payable on liquid' },
    })
    expect(JSON.parse(await prepare({ payment_hash: '00'.repeat(32) }))).toEqual({
      PayeePrepared: { Err: 'unknown invoice' },
    })
    expect(claimVhtlc).not.toHaveBeenCalled()
  })
})
