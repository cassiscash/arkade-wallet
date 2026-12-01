/**
 * Cassis payments and Cassis Order Protocol flows, wired to the wallet.
 *
 * Owns nothing but the wiring: the iroh endpoints (from the lazily loaded
 * wasm bindings), what the payer, payee and portal need, and the settlement
 * loop. Three endpoints, never one:
 *
 * - an ephemeral client endpoint, new on every unlock, that order flows and
 *   payment requests go out from, so merchants and routers cannot link a
 *   wallet's payments;
 * - the payee endpoint, whose key invoices name and which answers
 *   PREPARE_PAYEE and COMMIT;
 * - the payment portal's endpoint, which serves the wallet's `cop://` links.
 *
 * The last two have stable keys (see `lib/cassis/keys`) and come up once the
 * wallet has asked to be paid over Cassis, in one tab at a time (a Web Lock).
 */
import { ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { RestArkProvider, RestIndexerProvider } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { AspContext } from './asp'
import { WalletContext } from './wallet'
import { FiatContext } from './fiat'
import { consoleError } from '../lib/logs'
import { extractError } from '../lib/error'
import { Currencies } from '../lib/types'
import { getStorageItem } from '../lib/storage'
import { loadCassis, type CassisEndpoint, type CassisModule, type Invoice, type OrderStream } from '../lib/cassis/wasm'
import { getCassisKeys, subscribeCassisKeys, type CassisKeys } from '../lib/cassis/keys'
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
import { formatCopUri, newSessionId, uriName, type CopUri } from '../lib/cassis/cop/uri'
import { Portal, portalLink, type LinkTerms } from '../lib/cassis/portal'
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
const RECEIVER_LOCK = 'arkade-cassis-receiver'
/** Set once the wallet asked to be paid over Cassis: its endpoints come up on every unlock after that. */
const RECEIVING_KEY = 'cassis_receiving'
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
  /** A link to the wallet's payment portal, asking for `terms`. */
  receiveLink: (terms: LinkTerms) => Promise<string>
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
  const { fromFiatAmount } = useContext(FiatContext)
  const keys = useCassisKeys()
  const [receiving, setReceiving] = useState(() => getStorageItem(RECEIVING_KEY, false, (v) => v === 'true'))
  // New functions every render: read through refs, or every effect below
  // would rebind its endpoint and restart its loop on each render.
  const reloadRef = useRef(reloadWallet)
  reloadRef.current = reloadWallet
  const reload = useCallback(() => reloadRef.current().catch(consoleError), [])
  const fiatRef = useRef(fromFiatAmount)
  fiatRef.current = fromFiatAmount

  const network = aspInfo.url ? networkIdForOperator(aspInfo.url) : undefined
  const operator = useMemo<ArkadeOperator | undefined>(
    () => (aspInfo.url && aspInfo.signerPubkey ? operatorFromInfo(aspInfo.url, aspInfo) : undefined),
    [aspInfo],
  )
  const available = Boolean(initialized && svcWallet && keys && operator && network)

  const clientEndpoint = useRef<Promise<CassisEndpoint> | undefined>(undefined)
  /** The payee endpoint and portal endpoint, once up in this tab. */
  const receiver = useRef<
    | {
        promise: Promise<{ payee: CassisEndpoint; portal: CassisEndpoint }>
        resolve: (e: { payee: CassisEndpoint; portal: CassisEndpoint }) => void
      }
    | undefined
  >(undefined)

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

  const client = useCallback(async (cassis: CassisModule) => {
    clientEndpoint.current ??= cassis.CassisEndpoint.bind(undefined, undefined).catch((err) => {
      clientEndpoint.current = undefined
      throw err
    })
    return clientEndpoint.current
  }, [])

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

  // The payee and portal endpoints: once asked for, in one tab only.
  useEffect(() => {
    if (!available || !keys || !receiving) return
    const controller = new AbortController()
    let resolve!: (endpoints: { payee: CassisEndpoint; portal: CassisEndpoint }) => void
    const promise = new Promise<{ payee: CassisEndpoint; portal: CassisEndpoint }>((r) => (resolve = r))
    receiver.current = { promise, resolve }

    const serve = async () => {
      const cassis = await loadCassis()
      const payee = await cassis.CassisEndpoint.bind(keys.iroh, [cassis.hopAlpn()])
      const portalEndpoint = await cassis.CassisEndpoint.bind(keys.order, [cassis.orderAlpn()])
      try {
        const deps = await payeeDeps(payee)
        payee.serve(payeeHandler(deps), undefined)
        const portal = new Portal({
          issueInvoice: async ({ amountSat, description, note, expiresInSecs }) =>
            createInvoice(deps, {
              amountMsat: amountSat * 1000,
              expiresAt: unixNow() + expiresInSecs,
              memo: description,
              note,
            }),
          satsPerUnit: (currency: Currencies) => {
            const sats = fiatRef.current(1, currency)
            if (!(sats > 0) || !Number.isFinite(sats)) throw new Error(`no ${currency} price`)
            return sats
          },
          waitPaid,
        })
        portalEndpoint.serve(undefined, (stream: OrderStream) => {
          portal.serve(lineStream(stream)).catch((err) => consoleError(extractError(err), 'cassis: portal flow'))
        })
        resolve({ payee, portal: portalEndpoint })
        if (!controller.signal.aborted) {
          await new Promise<void>((done) => controller.signal.addEventListener('abort', () => done(), { once: true }))
        }
      } finally {
        await Promise.all([payee.close(), portalEndpoint.close()])
      }
    }
    const run = () => serve().catch((err) => consoleError(extractError(err), 'cassis: receiver endpoints failed'))
    if (navigator.locks) {
      navigator.locks.request(RECEIVER_LOCK, { signal: controller.signal }, run).catch((err) => {
        if ((err as Error)?.name !== 'AbortError') consoleError(extractError(err), 'cassis: receiver lock')
      })
    } else {
      run()
    }
    return () => {
      controller.abort()
      receiver.current = undefined
    }
  }, [available, keys, receiving, payeeDeps])

  const receiverEndpoints = useCallback(async () => {
    if (!receiving) {
      localStorage.setItem(RECEIVING_KEY, 'true')
      setReceiving(true)
    }
    // The effect above brings the endpoints up; wait for them (or another tab's lock).
    const deadline = Date.now() + 30_000
    while (!receiver.current && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    const pending = receiver.current
    if (!pending) throw new Error('the Cassis endpoints did not start')
    return Promise.race([
      pending.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('another tab is receiving Cassis payments; close it and retry')), 30_000),
      ),
    ])
  }, [receiving])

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

  // A new client endpoint per unlock: nothing links one session's payments to the next.
  useEffect(() => {
    if (available) return
    clientEndpoint.current?.then((endpoint) => endpoint.close()).catch(() => {})
    clientEndpoint.current = undefined
  }, [available])

  const openOrder = useCallback(
    async (uri: CopUri, session?: string): Promise<OpenedOrder> => {
      if (!available) throw new Error('unlock the wallet first')
      const cassis = await loadCassis()
      const endpoint = await client(cassis)
      const now = unixNow()
      const resume = Boolean(session)
      const id = session ?? newSessionId()
      const known = orders.get(id)
      const text = formatCopUri(uri)
      const record: OrderRecord = {
        session: id,
        uri: text,
        name: known?.name ?? uriName(uri),
        icon: known?.icon,
        singleUse: known?.singleUse ?? false,
        createdAt: known?.createdAt ?? now,
        lastOpenedAt: now,
        paid: known?.paid ?? [],
        issued: known?.issued ?? [],
        snapshot: known?.snapshot,
      }
      const stream = await endpoint.openOrder(uri.endpoint, uri.relay)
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
          merchants.put(text, {
            ...merchants.get(text),
            uri: text,
            name: name ?? uriName(uri),
            icon,
            lastUsedAt: now,
          })
        }
      })
      void opened.run()
      return { session: opened, record }
    },
    [available, client],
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
        endpoint: await client(b.cassis),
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
    [base, client, svcWallet, reload],
  )

  const invoiceForOffer = useCallback<CassisContextProps['invoiceForOffer']>(
    async ({ amountSat, description, peer, copSession }) => {
      const { payee } = await receiverEndpoints()
      const invoice = await createInvoice(await payeeDeps(payee), {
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
    [receiverEndpoints, payeeDeps],
  )

  const receiveLink = useCallback(
    async (terms: LinkTerms) => {
      const { portal } = await receiverEndpoints()
      return portalLink(portal.id, await portal.homeRelay(), terms)
    },
    [receiverEndpoints],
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

/** The payee endpoint's id, which the wallet's invoices name: derived from its secret without binding it. */
const payeeIds = new WeakMap<Uint8Array, string>()
const payeeId = (cassis: CassisModule, keys: CassisKeys): string => {
  const known = payeeIds.get(keys.iroh)
  if (known) return known
  const id = cassis.endpointId(keys.iroh)
  payeeIds.set(keys.iroh, id)
  return id
}
