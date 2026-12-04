/**
 * Cassis payments and Cassis Order Protocol flows, wired to the wallet.
 *
 * Owns nothing but the wiring: the iroh endpoints (from the lazily loaded
 * wasm bindings), what the payer, payee and portal need, and the settlement
 * loop. Endpoints with stable keys (see `lib/cassis/keys`):
 *
 * - the receiver endpoint names every invoice of the wallet and answers
 *   PREPARE_PAYEE and COMMIT for them, and serves its `cop://` links;
 * - one endpoint per peer the wallet talks to, routers and order servers
 *   alike, which only dials. Each peer sees its own key, the same every
 *   time. There are no ephemeral keys.
 *
 * They come up once first needed, in one tab at a time (a Web Lock): relays
 * reach a key in one place only.
 */
import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { RestArkProvider, RestIndexerProvider } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { AspContext } from './asp'
import { WalletContext } from './wallet'
import { consoleError } from '../lib/logs'
import { extractError } from '../lib/error'
import { getStorageItem } from '../lib/storage'
import { loadCassis, type CassisEndpoint, type CassisModule, type Invoice, type OrderStream } from '../lib/cassis/wasm'
import { getCassisKeys, peerKey, subscribeCassisKeys, type CassisKeys } from '../lib/cassis/keys'
import { networkIdForOperator } from '../lib/cassis/network'
import { operatorFromInfo, type ArkadeOperator } from '../lib/cassis/arkade'
import {
  PayError,
  payWithRoute,
  readOffer,
  unixNow,
  type PayNotes,
  type PayerDeps,
  type PaymentOffer,
} from '../lib/cassis/payer'
import { createInvoice, payeeHandler, type PayeeDeps } from '../lib/cassis/payee'
import { RouteFinder, type PayRoute } from '../lib/cassis/routes'
import { hasUnsettled, settleOnce } from '../lib/cassis/settle'
import { CopSession } from '../lib/cassis/cop/session'
import { formatCopUri, newSessionId, type CopUri } from '../lib/cassis/cop/uri'
import { Portal, portalLink } from '../lib/cassis/portal'
import {
  getRelays,
  merchants,
  orders,
  payments,
  rememberOrder,
  sentPayment,
  subscribeStore,
  type OrderRecord,
} from '../lib/cassis/store'

const SETTLE_INTERVAL_MS = 30_000
const ENDPOINT_LOCK = 'arkade-cassis-endpoint'
/** Set once the wallet asked to be paid over Cassis: its endpoint comes up on every unlock after that. */
const RECEIVING_KEY = 'cassis_receiving'
interface Endpoints {
  receiver: CassisEndpoint
  /** The endpoint the wallet talks to `peer` (an iroh id) from. */
  peer: (peer: string) => Promise<CassisEndpoint>
}

/** Routes a payment tries when PREPARE fails at a hop, as `pay_retrying` does. */
const MAX_ROUTES = 3

export interface OpenedOrder {
  session: CopSession
  record: OrderRecord
}

interface CassisContextProps {
  /** Whether the wallet can take part at all: unlocked, on an operator with a Cassis network. */
  available: boolean
  /** The wallet's network, e.g. `arkade::mutinynet`. */
  network: string | undefined
  /** Open an order flow; `session` resumes a recorded one. */
  openOrder: (uri: CopUri, session?: string) => Promise<OpenedOrder>
  /** Check an invoice before showing the payment screen. */
  readOffer: (invoice: unknown) => Promise<PaymentOffer>
  /** The ways to pay an offer, best first. */
  routes: (offer: PaymentOffer) => Promise<RouteFinder>
  /** Pay an offer over `route`, or the best of `routes`; resolves with the preimage. */
  pay: (
    offer: PaymentOffer,
    routes: RouteFinder,
    route?: PayRoute,
    notes?: Omit<PayNotes, 'onFunded'>,
  ) => Promise<string>
  /** Make the invoice that answers an `invoicerequest`. */
  invoiceForOffer: (params: {
    amountSat: number
    description?: string
    peer?: string
    copSession?: string
  }) => Promise<Invoice>
  /** A link to the wallet's payment portal, for `amountSat` or for what the payer chooses. */
  receiveLink: (amountSat?: number) => Promise<string>
}

const unavailable = async (): Promise<never> => {
  throw new Error('Cassis is not available')
}

export const CassisContext = createContext<CassisContextProps>({
  available: false,
  network: undefined,
  openOrder: unavailable,
  readOffer: unavailable,
  routes: unavailable,
  pay: unavailable,
  invoiceForOffer: unavailable,
  receiveLink: unavailable,
})

/** An order stream as the COP session and the portal read it. */
const lineStream = (stream: OrderStream) => ({
  send: (line: string) => stream.send(line),
  next: () => stream.next(),
  close: () => stream.close(),
  finish: () => stream.finish(),
})

const useCassisKeys = (): CassisKeys | undefined => {
  const [keys, setKeys] = useState(getCassisKeys)
  useEffect(() => subscribeCassisKeys(() => setKeys(getCassisKeys())), [])
  return keys
}

/** Resolves once `hash` is a completed received payment, or with `false` at `until`. */
const waitPaid = (hash: string, until: number): Promise<boolean> =>
  new Promise((resolve) => {
    const check = () => {
      const record = payments.get(hash)
      if (record?.direction === 'received' && record.status === 'completed') return finish(true)
      if (unixNow() >= until) finish(false)
    }
    const timer = setInterval(check, 5_000)
    const unsubscribe = subscribeStore(check)
    const finish = (paid: boolean) => {
      clearInterval(timer)
      unsubscribe()
      resolve(paid)
    }
    check()
  })

export const CassisProvider = ({ children }: { children: ReactNode }) => {
  const { aspInfo } = useContext(AspContext)
  const { svcWallet, initialized, reloadWallet } = useContext(WalletContext)
  const keys = useCassisKeys()
  const [receiving, setReceiving] = useState(() => getStorageItem(RECEIVING_KEY, false, (v) => v === 'true'))
  // New functions every render: read through refs, or every effect below
  // would rebind its endpoint and restart its loop on each render.
  const reloadRef = useRef(reloadWallet)
  reloadRef.current = reloadWallet
  const reload = useCallback(() => reloadRef.current().catch(consoleError), [])

  const network = aspInfo.url ? networkIdForOperator(aspInfo.url) : undefined
  const operator = useMemo<ArkadeOperator | undefined>(
    () => (aspInfo.url && aspInfo.signerPubkey ? operatorFromInfo(aspInfo.url, aspInfo) : undefined),
    [aspInfo],
  )
  const available = Boolean(initialized && svcWallet && keys && operator && network)

  /** Asked for this session, to pay or order, without receiving yet. */
  const [wanted, setWanted] = useState(false)
  /** The endpoints, once up in this tab. */
  const endpointsRef = useRef<{ promise: Promise<Endpoints>; resolve: (e: Endpoints) => void } | undefined>(undefined)

  const base = useCallback(async () => {
    if (!available || !svcWallet || !keys || !operator || !network) throw new Error('unlock the wallet first')
    const cassis = await loadCassis()
    const identity = svcWallet.identity
    const pubkey = hex.encode(await identity.xOnlyPublicKey())
    return {
      cassis,
      operator,
      network,
      keys,
      identity,
      pubkey,
      indexer: new RestIndexerProvider(operator.url),
      ark: new RestArkProvider(operator.url),
      ownAddress: () => svcWallet.getAddress(),
    }
  }, [available, svcWallet, keys, operator, network])

  const payeeDeps = useCallback(
    async (endpoint: PayeeDeps['endpoint']): Promise<PayeeDeps> => {
      const b = await base()
      return {
        cassis: b.cassis,
        operator: b.operator,
        network: b.network,
        identity: b.identity,
        invoiceSecret: b.keys.invoice,
        receiverPubkey: b.pubkey,
        endpoint,
        indexer: b.indexer,
        ark: b.ark,
        claimAddress: b.ownAddress,
        onClaimed: () => void reload(),
      }
    },
    [base, reload],
  )

  // The endpoints: once asked for, in one tab only. Starting to receive while
  // they are up for an order must not rebind them, or the order would drop.
  const up = receiving || wanted
  useEffect(() => {
    if (!available || !keys || !up) return
    const controller = new AbortController()
    let resolve!: (endpoints: Endpoints) => void
    const promise = new Promise<Endpoints>((r) => (resolve = r))
    endpointsRef.current = { promise, resolve }

    const serve = async () => {
      const cassis = await loadCassis()
      const endpoint = await cassis.CassisEndpoint.bind(keys.iroh, [cassis.hopAlpn(), cassis.orderAlpn()])
      const peers = new Map<string, Promise<CassisEndpoint>>()
      const peer = (id: string) => {
        id = id.trim().toLowerCase()
        let bound = peers.get(id)
        if (!bound) {
          bound = (async () => {
            // Only dials: what the wallet is paid stays on the receiver endpoint.
            const peerEndpoint = await cassis.CassisEndpoint.bind(peerKey(keys, id), undefined)
            if (controller.signal.aborted) {
              await peerEndpoint.close()
              throw new Error('Cassis stopped')
            }
            return peerEndpoint
          })()
          bound.catch(() => peers.delete(id))
          peers.set(id, bound)
        }
        return bound
      }
      try {
        const deps = await payeeDeps(endpoint)
        const portal = new Portal({
          issueInvoice: async ({ amountSat, expiresInSecs }) =>
            createInvoice(deps, { amountMsat: amountSat * 1000, expiresAt: unixNow() + expiresInSecs }),
          waitPaid,
        })
        endpoint.serve(payeeHandler(deps), (stream: OrderStream) => {
          portal.serve(lineStream(stream)).catch((err) => consoleError(extractError(err), 'cassis: portal flow'))
        })
        resolve({ receiver: endpoint, peer })
        if (!controller.signal.aborted) {
          await new Promise<void>((done) => controller.signal.addEventListener('abort', () => done(), { once: true }))
        }
      } finally {
        const closing = [...peers.values()].map((bound) => bound.then((e) => e.close()).catch(() => {}))
        await Promise.all([endpoint.close(), ...closing])
      }
    }
    const run = () => serve().catch((err) => consoleError(extractError(err), 'cassis: endpoint failed'))
    if (navigator.locks) {
      navigator.locks.request(ENDPOINT_LOCK, { signal: controller.signal }, run).catch((err) => {
        if ((err as Error)?.name !== 'AbortError') consoleError(extractError(err), 'cassis: endpoint lock')
      })
    } else {
      run()
    }
    return () => {
      controller.abort()
      endpointsRef.current = undefined
    }
  }, [available, keys, up, payeeDeps])

  /** The endpoints; `receive` also keeps them up on every unlock after this one. */
  const endpoints = useCallback(
    async (receive = false) => {
      if (receive && !receiving) {
        localStorage.setItem(RECEIVING_KEY, 'true')
        setReceiving(true)
      }
      if (!receiving) setWanted(true)
      // The effect above brings the endpoints up; wait for them (or another tab's lock).
      const deadline = Date.now() + 30_000
      while (!endpointsRef.current && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      const pending = endpointsRef.current
      if (!pending) throw new Error('the Cassis endpoint did not start')
      return Promise.race([
        pending.promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('another tab is using Cassis; close it and retry')), 30_000),
        ),
      ])
    },
    [receiving],
  )

  /** Sends each `cassis-hop` request from the endpoint for the peer it goes to. */
  const peerRequests = useCallback(async (): Promise<PayerDeps['endpoint']> => {
    const { peer } = await endpoints()
    return { hopRequest: async (id, relay, request) => (await peer(id)).hopRequest(id, relay, request) }
  }, [endpoints])

  // Settlement: refund what nobody claimed, learn what they did.
  useEffect(() => {
    if (!available) return
    let running = false
    const tick = async () => {
      if (running || (!hasUnsettled() && !payments.list().some((p) => p.status === 'pending'))) return
      running = true
      try {
        const { operator, identity, indexer, ark, ownAddress } = await base()
        const outcome = await settleOnce({ operator, identity, indexer, ark, refundAddress: ownAddress })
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

  const openOrder = useCallback(
    async (uri: CopUri, session?: string): Promise<OpenedOrder> => {
      if (!available) throw new Error('unlock the wallet first')
      const opener = await (await endpoints()).peer(uri.endpoint)
      const now = unixNow()
      const resume = Boolean(session)
      const id = session ?? newSessionId()
      const known = orders.get(id)
      const text = formatCopUri(uri)
      const record: OrderRecord = {
        session: id,
        uri: text,
        name: known?.name,
        icon: known?.icon,
        singleUse: known?.singleUse ?? false,
        createdAt: known?.createdAt ?? now,
        lastOpenedAt: now,
        paid: known?.paid ?? [],
        issued: known?.issued ?? [],
        snapshot: known?.snapshot,
      }
      const stream = await opener.openOrder(uri.endpoint, uri.relay)
      rememberOrder(record)
      const opened = new CopSession(lineStream(stream), uri, id, resume)
      // What the server says of itself, once it does, and whenever that changes.
      let said = ''
      opened.subscribe(() => {
        if (!opened.getState().hasMetadata) return
        const { name, icon } = opened.metadata
        const singleUse = opened.singleUse
        const saying = JSON.stringify([name, icon, singleUse])
        if (saying === said) return
        said = saying
        orders.update(id, (r) => ({ ...r, name: name ?? r.name, icon: icon ?? r.icon, singleUse }))
        if (!singleUse) {
          const saved = merchants.get(text)
          merchants.put(text, {
            ...saved,
            uri: text,
            name: name ?? saved?.name,
            icon,
            lastUsedAt: now,
          })
        }
      })
      void opened.run()
      return { session: opened, record }
    },
    [available, endpoints],
  )

  const readOfferFn = useCallback(
    async (invoice: unknown) => {
      const { cassis, network, keys } = await base()
      return readOffer({ cassis, network, ownPayee: payeeId(cassis, keys) }, invoice)
    },
    [base],
  )

  const routes = useCallback(
    async (offer: PaymentOffer) => {
      const { cassis, network } = await base()
      const finder = new RouteFinder(cassis, offer.invoice, network, getRelays())
      // Around the hops earlier attempts to pay it failed at.
      for (const hop of sentPayment(offer.invoice.payment_hash)?.failedHops ?? []) finder.skipHop(hop)
      return finder
    },
    [base],
  )

  const pay = useCallback<CassisContextProps['pay']>(
    async (offer, finder, route, notes = {}) => {
      const b = await base()
      const deps: PayerDeps = {
        cassis: b.cassis,
        endpoint: await peerRequests(),
        operator: b.operator,
        network: b.network,
        senderPubkey: b.pubkey,
        indexer: b.indexer,
        fund: ({ address, amount, lastingUntil }) =>
          svcWallet!.send({
            recipients: [{ address, amount }],
            inputExpiryFloor: { kind: 'time', value: BigInt(lastingUntil) },
          }),
      }
      const hash = offer.invoice.payment_hash
      const remember = () => {
        if (notes.copSession) {
          orders.update(notes.copSession, (r) => ({ ...r, paid: [...new Set([...r.paid, hash])] }))
        }
      }
      try {
        let next = route ?? (await finder.next())
        for (let attempt = 1; ; attempt++) {
          try {
            return await payWithRoute(deps, offer.invoice, next, {
              ...notes,
              onFunded: () => {
                remember()
                void reload()
              },
            })
          } catch (err) {
            // Only a PREPARE refused at a hop leaves nothing locked: route around its router.
            if (!(err instanceof PayError && err.phase === 'prepare' && err.hop) || attempt >= MAX_ROUTES) throw err
            finder.skipRouter(err.hop.node)
            try {
              next = await finder.next()
            } catch {
              throw err
            }
          }
        }
      } finally {
        void reload()
      }
    },
    [base, peerRequests, svcWallet, reload],
  )

  const invoiceForOffer = useCallback<CassisContextProps['invoiceForOffer']>(
    async ({ amountSat, description, peer, copSession }) => {
      const { receiver } = await endpoints(true)
      const invoice = await createInvoice(await payeeDeps(receiver), {
        amountMsat: amountSat * 1000,
        expiresAt: unixNow() + 15 * 60,
        memo: description,
        peer,
        copSession,
        record: true,
      })
      if (copSession) {
        orders.update(copSession, (r) => ({ ...r, issued: [...new Set([...r.issued, invoice.payment_hash])] }))
      }
      return invoice
    },
    [endpoints, payeeDeps],
  )

  const receiveLink = useCallback(
    async (amountSat?: number) => {
      const { receiver } = await endpoints(true)
      return portalLink(receiver.id, await receiver.homeRelay(), amountSat)
    },
    [endpoints],
  )

  return (
    <CassisContext.Provider
      value={{
        available,
        network,
        openOrder,
        readOffer: readOfferFn,
        routes,
        pay,
        invoiceForOffer,
        receiveLink,
      }}
    >
      {children}
    </CassisContext.Provider>
  )
}

/** The receiver endpoint's id, which the wallet's invoices name: derived from its secret without binding it. */
const payeeIds = new WeakMap<Uint8Array, string>()
const payeeId = (cassis: CassisModule, keys: CassisKeys): string => {
  const known = payeeIds.get(keys.iroh)
  if (known) return known
  const id = cassis.endpointId(keys.iroh)
  payeeIds.set(keys.iroh, id)
  return id
}
