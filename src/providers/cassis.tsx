/**
 * Cassis payments and Cassis Order Protocol flows, wired to the wallet.
 *
 * Owns nothing but the wiring: the iroh endpoints (from the lazily loaded
 * wasm bindings), the deps the payer and payee need, and the settlement loop.
 * Two endpoints, never one: order flows and COMMITs leave from an ephemeral
 * endpoint so merchants cannot link a wallet's orders, while invoices name the
 * wallet's stable payee endpoint, derived from its key (see `lib/cassis/keys`).
 * The payee endpoint only comes up while an invoice of this wallet can still
 * be paid, and in one tab at a time.
 */
import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { RestArkProvider, RestIndexerProvider, type Identity } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { AspContext } from './asp'
import { WalletContext } from './wallet'
import { consoleError } from '../lib/logs'
import { extractError } from '../lib/error'
import { loadCassis, type CassisEndpoint, type CassisModule, type Invoice } from '../lib/cassis/wasm'
import { canDeriveCassisSecrets, irohSecret, type DeterministicSigner } from '../lib/cassis/keys'
import { networkIdForOperator } from '../lib/cassis/network'
import { operatorFromInfo, type ArkadeOperator } from '../lib/cassis/arkade'
import { payInvoice, preparePayment, unixNow, type PayableInvoice, type PayerDeps } from '../lib/cassis/payer'
import { createInvoice, openInvoices, payeeHandler, type PayeeDeps } from '../lib/cassis/payee'
import { hasUnsettled, settleOnce } from '../lib/cassis/settle'
import { CopSession } from '../lib/cassis/cop/session'
import type { CopUri } from '../lib/cassis/cop/uri'
import { flowKey, flows, type FlowRecord } from '../lib/cassis/store'

const SETTLE_INTERVAL_MS = 30_000
const PAYEE_LOCK = 'arkade-cassis-payee'

export interface OpenedFlow {
  session: CopSession
  flow: FlowRecord
}

interface CassisContextProps {
  /** Whether the wallet can take part at all (unlocked, with a key that can derive Cassis secrets). */
  available: boolean
  /** Connect to an order server; reopens `flowId`'s order when given. */
  openOrder: (uri: CopUri, flowId?: string) => Promise<OpenedFlow>
  /** Check an invoice from an order flow before showing the payment screen. */
  preparePayment: (raw: string) => Promise<PayableInvoice>
  /** Pay a prepared invoice; resolves with the preimage. */
  pay: (payable: PayableInvoice, flowId?: string) => Promise<string>
  /** Issue an invoice for an `invoiceRequest`, served while it can be paid. */
  issueInvoice: (params: {
    amountMsat: number
    description?: string
    expiresAt: number
    flowId?: string
  }) => Promise<Invoice>
}

const unavailable = async (): Promise<never> => {
  throw new Error('Cassis is not available')
}

export const CassisContext = createContext<CassisContextProps>({
  available: false,
  openOrder: unavailable,
  preparePayment: unavailable,
  pay: unavailable,
  issueInvoice: unavailable,
})

const randomFlowId = (): string => {
  // 128 bits: the (claim, id) pair is a bearer token for the order.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

type Signer = Identity & DeterministicSigner

export const CassisProvider = ({ children }: { children: ReactNode }) => {
  const { aspInfo } = useContext(AspContext)
  const { svcWallet, initialized, reloadWallet } = useContext(WalletContext)
  const [payeeWanted, setPayeeWanted] = useState(false)
  // A new function every render: read through a ref, or every effect below
  // would rebind its endpoint and restart its loop on each render.
  const reloadRef = useRef(reloadWallet)
  reloadRef.current = reloadWallet
  const reload = useCallback(() => reloadRef.current().catch(consoleError), [])

  const identity = svcWallet?.identity as Identity | undefined
  const signer = identity && canDeriveCassisSecrets(identity) ? (identity as Signer) : undefined
  const available = Boolean(initialized && svcWallet && signer && aspInfo.url && aspInfo.signerPubkey)

  const operator = useMemo<ArkadeOperator | undefined>(
    () => (aspInfo.url && aspInfo.signerPubkey ? operatorFromInfo(aspInfo.url, aspInfo) : undefined),
    [aspInfo],
  )

  const clientEndpoint = useRef<Promise<CassisEndpoint> | undefined>(undefined)
  const payeeEndpoint = useRef<{ promise: Promise<CassisEndpoint>; resolve: (e: CassisEndpoint) => void } | undefined>(
    undefined,
  )

  const base = useCallback(async () => {
    if (!available || !svcWallet || !signer || !operator) throw new Error('unlock the wallet first')
    const cassis = await loadCassis()
    const pubkey = hex.encode(await signer.xOnlyPublicKey())
    return {
      cassis,
      operator,
      signer,
      pubkey,
      indexer: new RestIndexerProvider(operator.url),
      ark: new RestArkProvider(operator.url),
      ownAddress: () => svcWallet.getAddress(),
    }
  }, [available, svcWallet, signer, operator])

  const client = useCallback(async (cassis: CassisModule) => {
    clientEndpoint.current ??= cassis.CassisEndpoint.bind(undefined).catch((err) => {
      clientEndpoint.current = undefined
      throw err
    })
    return clientEndpoint.current
  }, [])

  const payeeDeps = useCallback(
    async (endpoint: Pick<CassisEndpoint, 'id' | 'homeRelay' | 'signInvoice'>): Promise<PayeeDeps> => {
      const { cassis, operator, signer, pubkey, indexer, ark, ownAddress } = await base()
      return {
        cassis,
        operator,
        networkId: networkIdForOperator(operator.url),
        identity: signer,
        receiverPubkey: pubkey,
        endpoint,
        indexer,
        ark,
        claimAddress: ownAddress,
        onClaimed: () => void reload(),
      }
    },
    [base, reload],
  )

  // Payee endpoint: up while an invoice can still be paid, in one tab only.
  useEffect(() => {
    if (!available || !signer) return
    if (!payeeWanted && openInvoices().length === 0) return
    const controller = new AbortController()
    let resolve!: (endpoint: CassisEndpoint) => void
    const promise = new Promise<CassisEndpoint>((r) => (resolve = r))
    payeeEndpoint.current = { promise, resolve }

    const serve = async () => {
      const cassis = await loadCassis()
      const endpoint = await cassis.CassisEndpoint.bind(await irohSecret(signer))
      try {
        endpoint.serveHop(payeeHandler(await payeeDeps(endpoint)))
        resolve(endpoint)
        if (!controller.signal.aborted) {
          await new Promise<void>((done) => controller.signal.addEventListener('abort', () => done(), { once: true }))
        }
      } finally {
        await endpoint.close()
      }
    }
    const run = () => serve().catch((err) => consoleError(extractError(err), 'cassis: payee endpoint failed'))
    if (navigator.locks) {
      navigator.locks.request(PAYEE_LOCK, { signal: controller.signal }, run).catch((err) => {
        if ((err as Error)?.name !== 'AbortError') consoleError(extractError(err), 'cassis: payee lock')
      })
    } else {
      run()
    }
    return () => {
      controller.abort()
      payeeEndpoint.current = undefined
    }
  }, [available, signer, payeeWanted, payeeDeps])

  // Settlement: refund what payees never claimed, learn what they did.
  useEffect(() => {
    if (!available) return
    let running = false
    const tick = async () => {
      if (running || !hasUnsettled()) return
      running = true
      try {
        const { operator, signer, indexer, ark, ownAddress } = await base()
        const outcome = await settleOnce({ operator, identity: signer, indexer, ark, refundAddress: ownAddress })
        if (outcome.refunded.length || outcome.completed.length) await reload()
      } catch (err) {
        consoleError(extractError(err), 'cassis: settlement')
      } finally {
        running = false
      }
    }
    tick()
    const interval = setInterval(tick, SETTLE_INTERVAL_MS)
    return () => clearInterval(interval)
  }, [available, base, reload])

  // A new client endpoint per unlock: nothing links one session's orders to the next.
  useEffect(() => {
    if (available) return
    clientEndpoint.current?.then((endpoint) => endpoint.close()).catch(() => {})
    clientEndpoint.current = undefined
  }, [available])

  const openOrder = useCallback(
    async (uri: CopUri, flowId?: string): Promise<OpenedFlow> => {
      const cassis = await loadCassis()
      const endpoint = await client(cassis)
      const now = unixNow()
      const id = flowId ?? randomFlowId()
      const key = flowKey(uri.endpoint, id)
      const known = flows.get(key)
      const flow: FlowRecord = {
        id,
        endpoint: uri.endpoint,
        relay: uri.relay ?? known?.relay,
        claim: uri.claim ?? known?.claim,
        name: uri.name ?? known?.name,
        createdAt: known?.createdAt ?? now,
        lastOpenedAt: now,
        paid: known?.paid ?? [],
        issued: known?.issued ?? [],
      }
      const handshake = JSON.stringify(flow.claim === undefined ? { id } : { claim: flow.claim, id })
      const stream = await endpoint.openOrder(flow.endpoint, flow.relay, handshake)
      flows.put(key, flow)
      const session = new CopSession(stream)
      session.run()
      return { session, flow }
    },
    [client],
  )

  const preparePaymentFn = useCallback(
    async (raw: string) => {
      const { cassis, operator } = await base()
      return preparePayment({ cassis, operator }, raw)
    },
    [base],
  )

  const pay = useCallback(
    async (payable: PayableInvoice, flowId?: string) => {
      const { cassis, operator, pubkey, indexer } = await base()
      const deps: PayerDeps = {
        cassis,
        operator,
        endpoint: await client(cassis),
        wallet: { send: (params) => svcWallet!.send(params) },
        senderPubkey: pubkey,
        indexer,
      }
      const hash = payable.invoice.payment_hash
      const record = (key: string) => flows.update(key, (f) => ({ ...f, paid: [...new Set([...f.paid, hash])] }))
      const flowEntry = flowId ? flows.list().find((f) => f.id === flowId) : undefined
      try {
        return await payInvoice(deps, payable, {
          flowId,
          onFunded: () => {
            if (flowEntry) record(flowKey(flowEntry.endpoint, flowEntry.id))
            void reload()
          },
        })
      } finally {
        void reload()
      }
    },
    [base, client, svcWallet, reload],
  )

  const issueInvoice = useCallback<CassisContextProps['issueInvoice']>(
    async (params) => {
      setPayeeWanted(true)
      // The effect above brings the endpoint up; wait for it (or another tab's lock).
      const deadline = Date.now() + 30_000
      while (!payeeEndpoint.current && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      const pending = payeeEndpoint.current
      if (!pending) throw new Error('the payee endpoint did not start')
      const endpoint = await Promise.race([
        pending.promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('another tab is receiving Cassis payments; close it and retry')), 30_000),
        ),
      ])
      const invoice = await createInvoice(await payeeDeps(endpoint), params)
      if (params.flowId) {
        const entry = flows.list().find((f) => f.id === params.flowId)
        if (entry) {
          flows.update(flowKey(entry.endpoint, entry.id), (f) => ({
            ...f,
            issued: [...new Set([...f.issued, invoice.payment_hash])],
          }))
        }
      }
      return invoice
    },
    [payeeDeps],
  )

  return (
    <CassisContext.Provider value={{ available, openOrder, preparePayment: preparePaymentFn, pay, issueInvoice }}>
      {children}
    </CassisContext.Provider>
  )
}
