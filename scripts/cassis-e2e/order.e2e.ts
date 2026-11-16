/**
 * End to end: this wallet's Cassis payer, payee and Order Protocol client
 * against a real cassis node (`cassis-wallet order-demo`) on an Arkade
 * operator, over iroh relays. Run through `scripts/cassis-e2e/run.sh`, which
 * builds the merchant and sets:
 *
 *   CASSIS_E2E_OPERATOR  arkd URL       CASSIS_E2E_ESPLORA  Esplora URL
 *   CASSIS_E2E_NOTE      arknote to fund the merchant with
 *   CASSIS_E2E_COP       the merchant's cop: URI, to reuse a running one
 *
 * Drives the same code the Order screen drives, minus React.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  ArkNote,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  RestArkProvider,
  RestIndexerProvider,
  SingleKey,
  Wallet,
} from '@arkade-os/sdk'
import { loadCassis, type CassisEndpoint, type CassisModule } from '../../src/lib/cassis/wasm'
import { operatorFromInfo, type ArkadeOperator } from '../../src/lib/cassis/arkade'
import { networkIdForOperator } from '../../src/lib/cassis/network'
import { payInvoice, preparePayment } from '../../src/lib/cassis/payer'
import { createInvoice, payeeHandler } from '../../src/lib/cassis/payee'
import { irohSecret } from '../../src/lib/cassis/keys'
import { invoices, payments } from '../../src/lib/cassis/store'
import { parseCopUri } from '../../src/lib/cassis/cop/uri'
import { CopSession } from '../../src/lib/cassis/cop/session'
import { offerExpirySecs, offerMsat } from '../../src/lib/cassis/cop/offer'
import type { Json } from '../../src/lib/cassis/cop/data'

const env = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is not set; run scripts/cassis-e2e/run.sh`)
  return value
}

const until = async (what: string, ready: () => boolean | Promise<boolean>, timeoutMs = 120_000) => {
  const deadline = Date.now() + timeoutMs
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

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

describe('cassis order flow against cassis-wallet order-demo', () => {
  const identity = SingleKey.fromRandomBytes()
  let wallet: Wallet
  let operator: ArkadeOperator
  let cassis: CassisModule
  let client: CassisEndpoint
  let payeeEndpoint: CassisEndpoint | undefined
  let session: CopSession

  beforeAll(async () => {
    globalThis.localStorage = memoryStorage()
    // The bundler serves the wasm in the app; here it comes off the disk.
    const bindings = await import('../../vendor/cassis-wasm/cassis_wasm.js')
    const wasm = readFileSync(fileURLToPath(new URL('../../vendor/cassis-wasm/cassis_wasm_bg.wasm', import.meta.url)))
    await bindings.default({ module_or_path: wasm })
    cassis = await loadCassis()

    const url = env('CASSIS_E2E_OPERATOR')
    wallet = await Wallet.create({
      identity,
      arkServerUrl: url,
      esploraUrl: env('CASSIS_E2E_ESPLORA'),
      storage: {
        walletRepository: new InMemoryWalletRepository(),
        contractRepository: new InMemoryContractRepository(),
      },
      minCheckpointExitDelaySeconds: 512n,
      minBatchExpirySeconds: 512n,
    })
    operator = operatorFromInfo(url, await new RestArkProvider(url).getInfo())
    const note = ArkNote.fromString(env('CASSIS_E2E_NOTE'))
    await wallet.settle({
      inputs: [note],
      outputs: [{ address: await wallet.getAddress(), amount: BigInt(note.value) }],
    })
    client = await cassis.CassisEndpoint.bind(undefined)
  }, 180_000)

  afterAll(async () => {
    session?.close()
    await payeeEndpoint?.close()
    await client?.close()
  })

  it('orders, pays the merchant, and receives a refund', async () => {
    const uri = parseCopUri(env('CASSIS_E2E_COP'))
    const id = hex.encode(crypto.getRandomValues(new Uint8Array(16)))
    session = new CopSession(await client.openOrder(uri.endpoint, uri.relay, JSON.stringify({ claim: uri.claim, id })))
    void session.run()

    const surface = () => session.getState().surfaces.find((s) => s.id === 'coffee')
    const component = (componentId: string) => surface()?.components[componentId]
    const event = (componentId: string) =>
      (component(componentId)?.action as { event: { name: string; context?: unknown } }).event
    const act = (componentId: string) =>
      session.sendAction({
        surfaceId: 'coffee',
        sourceComponentId: componentId,
        event: event(componentId),
        scope: { base: '' },
      })

    await until('the menu', () => Boolean(component('espresso_button')))
    await act('espresso_button')
    await until('the cart', () => (surface()?.model as { cart?: { count?: number } }).cart?.count === 1)
    session.setValue('coffee', '/order/note', 'e2e' as Json)
    await act('pay')
    await until('an invoice', () => session.getState().invoiceSeq > 0)

    // Pay it as the payment screen does.
    const payable = preparePayment({ cassis, operator }, session.getState().invoice!.invoice)
    expect(payable.sats).toBe(1500)
    const before = (await wallet.getBalance()).available
    const preimage = await payInvoice(
      {
        cassis,
        operator,
        endpoint: client,
        wallet,
        senderPubkey: hex.encode(await identity.xOnlyPublicKey()),
        indexer: new RestIndexerProvider(operator.url),
      },
      payable,
    )
    expect(hex.encode(sha256(hex.decode(preimage)))).toBe(payable.invoice.payment_hash)
    expect(payments.get(payable.invoice.payment_hash)?.status).toBe('completed')
    await until('the receipt', () => Boolean(component('refund')))
    expect((await wallet.getBalance()).available).toBe(before - 1500)

    // Ask for the refund: the merchant offers money, the wallet invoices it as a payee.
    payeeEndpoint = await cassis.CassisEndpoint.bind(await irohSecret(identity))
    const payeeDeps = {
      cassis,
      operator,
      networkId: networkIdForOperator(operator.url),
      identity,
      receiverPubkey: hex.encode(await identity.xOnlyPublicKey()),
      endpoint: payeeEndpoint,
      indexer: new RestIndexerProvider(operator.url),
      ark: new RestArkProvider(operator.url),
      claimAddress: () => wallet.getAddress(),
    }
    payeeEndpoint.serveHop(payeeHandler(payeeDeps))
    await act('refund')
    await until('an offer', () => session.getState().invoiceRequestSeq > 0)
    const offer = session.getState().invoiceRequest!
    const amountMsat = offerMsat(offer.amount, offer.currency, () => NaN)
    expect(amountMsat).toBe(1_000_000)
    const invoice = await createInvoice(payeeDeps, {
      amountMsat: amountMsat!,
      description: offer.memo,
      expiresAt: Math.floor(Date.now() / 1000) + offerExpirySecs(offer.expiresIn),
    })
    await session.sendInvoice(JSON.stringify(invoice))
    await until('the refund claim', () => invoices.get(invoice.payment_hash)?.status === 'claimed', 180_000)
    await until('the refunded receipt', () => Boolean(component('refunded')))
    await until('the refund in the balance', async () => (await wallet.getBalance()).available === before - 500)
  }, 600_000)
})
