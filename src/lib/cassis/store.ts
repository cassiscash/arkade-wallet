/**
 * The wallet's Cassis records, in localStorage (so a wallet reset clears them
 * with everything else):
 *
 * - payments, both ways, keyed by payment hash. A sent payment is journaled
 *   before its HTLC is funded, so a crash can never leave money locked without
 *   a record to refund it from. Invoices need no record to be claimed (see
 *   `invoice.ts`): received payments are kept for the history only;
 * - Cassis Order Protocol flows, by their `session`: where the order lives, the
 *   bearer `session` that resumes it, and the last screen it showed;
 * - merchants: the reusable `cop://` URIs flows started from, to start new ones;
 * - the nostr relays router announcements are read from.
 */
import type { ResolvedTree } from 'hypereffect/client'
import { getStorageItem } from '../storage'
import type { ArkadeDescriptor } from './arkade'
import type { Invoice, RouteAnnouncement } from './wasm'

const PAYMENTS_KEY = 'cassis_payments'
const ORDERS_KEY = 'cassis_orders'
const MERCHANTS_KEY = 'cassis_merchants'
const RELAYS_KEY = 'cassis_relays'

/** Order flows kept, newest first; older ones are forgotten. */
export const MAX_ORDERS = 100
/** Larger last screens are not kept. */
const MAX_SNAPSHOT_CHARS = 64 * 1024

export type SentStatus =
  /** Journaled, the HTLC not known to be funded yet. */
  | 'funding'
  /** Funded; neither claimed nor refunded. */
  | 'pending'
  | 'completed'
  | 'refunded'
  /** Nothing was locked: another attempt may pay it. */
  | 'failed'

export type ReceivedStatus = 'pending' | 'completed' | 'expired'

/** A hop of a route, as the history shows it. */
export interface RouteHop {
  /** The router's node key, x-only hex. */
  node: string
  from: string
  to: string
  feeBaseMsat: number
  feePpm: number
  /** What the router calls itself on nostr, once known. */
  name?: string
}

export const routeHop = (announcement: RouteAnnouncement): RouteHop => ({
  node: announcement.node_pubkey,
  from: announcement.from,
  to: announcement.to,
  feeBaseMsat: announcement.fee_base_msat,
  feePpm: announcement.fee_ppm,
})

/** The HTLC this wallet funded for a sent payment: the first leg of its route. */
export interface FundedHtlc {
  network: string
  amountMsat: number
  expiry: number
  descriptor: ArkadeDescriptor
}

interface PaymentBase {
  paymentHash: string
  /** What the invoice asks, in msat. */
  amountMsat: number
  description?: string
  /** Who it is paid to or by, as the order server called itself. */
  peer?: string
  /** The order flow it was paid or issued in. */
  copSession?: string
  error?: string
  createdAt: number
  expiresAt: number
  settledAt?: number
}

export interface SentPayment extends PaymentBase {
  direction: 'sent'
  status: SentStatus
  invoice: Invoice
  htlc?: FundedHtlc
  /** Its hops; none when paid directly. */
  route: RouteHop[]
  /** Proof of payment, once known. */
  preimage?: string
  fundingTxid?: string
  refundTxids?: string[]
  /** The hop an attempt failed at, and why. */
  failedHop?: number
  hopError?: string
  /** Hops earlier attempts failed at, to route around. */
  failedHops: RouteHop[]
}

export interface ReceivedPayment extends PaymentBase {
  direction: 'received'
  status: ReceivedStatus
  invoice?: Invoice
  claimTxid?: string
  /** The note the payer left on the portal's page. */
  note?: string
}

export type PaymentRecord = SentPayment | ReceivedPayment

export interface OrderRecord {
  /** The client-generated session, 128 bits of randomness: a bearer token for the order. */
  session: string
  /** The `cop://` URI the flow started from. */
  uri: string
  /** What the server calls itself, from its metadata or the URI. */
  name?: string
  icon?: string
  /** The server said its URI starts one flow only. */
  singleUse: boolean
  createdAt: number
  lastOpenedAt: number
  /** Payment hashes of the invoices paid or issued in this flow. */
  paid: string[]
  issued: string[]
  /** The last screen the flow showed, to look at offline. */
  snapshot?: ResolvedTree[]
}

export interface MerchantRecord {
  uri: string
  name?: string
  icon?: string
  /** What the user renamed it to. */
  label?: string
  lastUsedAt: number
}

const readMap = <T>(key: string): Record<string, T> =>
  getStorageItem<Record<string, T>>(key, {}, (value) => JSON.parse(value) as Record<string, T>)

const writeMap = <T>(key: string, map: Record<string, T>) => localStorage.setItem(key, JSON.stringify(map))

const listeners = new Set<() => void>()

/** Called after any record changes, from this tab. */
export const subscribeStore = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const changed = () => {
  for (const listener of listeners) listener()
}

const table = <T>(key: string) => ({
  get: (id: string): T | undefined => readMap<T>(key)[id],
  list: (): T[] => Object.values(readMap<T>(key)),
  /** Throws when storage is unavailable: callers that journal funds must know. */
  put: (id: string, value: T) => {
    writeMap(key, { ...readMap<T>(key), [id]: value })
    changed()
  },
  update: (id: string, change: (value: T) => T): T | undefined => {
    const map = readMap<T>(key)
    if (!map[id]) return undefined
    map[id] = change(map[id])
    writeMap(key, map)
    changed()
    return map[id]
  },
  remove: (id: string) => {
    const map = readMap<T>(key)
    delete map[id]
    writeMap(key, map)
    changed()
  },
})

/** Keyed by payment hash. */
export const payments = table<PaymentRecord>(PAYMENTS_KEY)
/** Keyed by session. */
export const orders = table<OrderRecord>(ORDERS_KEY)
/** Keyed by URI. */
export const merchants = table<MerchantRecord>(MERCHANTS_KEY)

export const sentPayment = (hash: string): SentPayment | undefined => {
  const record = payments.get(hash)
  return record?.direction === 'sent' ? record : undefined
}

export const updateSent = (hash: string, change: (record: SentPayment) => SentPayment): SentPayment | undefined =>
  payments.update(hash, (record) => (record.direction === 'sent' ? change(record) : record)) as SentPayment | undefined

export const updateReceived = (
  hash: string,
  change: (record: ReceivedPayment) => ReceivedPayment,
): ReceivedPayment | undefined =>
  payments.update(hash, (record) => (record.direction === 'received' ? change(record) : record)) as
    | ReceivedPayment
    | undefined

/** Sent payments whose coins are locked: neither claimed nor taken back yet. */
export const lockedPayments = (): SentPayment[] =>
  payments
    .list()
    .filter(
      (record): record is SentPayment =>
        record.direction === 'sent' && (record.status === 'funding' || record.status === 'pending'),
    )

/** Remember an order flow, forgetting the oldest past `MAX_ORDERS`. */
export const rememberOrder = (record: OrderRecord) => {
  const map = readMap<OrderRecord>(ORDERS_KEY)
  map[record.session] = record
  const sessions = Object.values(map).sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
  for (const old of sessions.slice(MAX_ORDERS)) delete map[old.session]
  writeMap(ORDERS_KEY, map)
  changed()
}

export const saveSnapshot = (session: string, snapshot: ResolvedTree[]) => {
  const json = JSON.stringify(snapshot)
  orders.update(session, (record) => ({
    ...record,
    snapshot: json.length <= MAX_SNAPSHOT_CHARS ? snapshot : undefined,
  }))
}

/**
 * The order flow the Arkade transaction `txid` was made in: the lock of a
 * payment, its refund, or the claim of a received one.
 */
export const orderOfTransaction = (txid: string): OrderRecord | undefined =>
  txid ? ordersByTransaction().get(txid) : undefined

let transactionIndex: { payments: string | null; orders: string | null; index: Map<string, OrderRecord> } | undefined

const rawItem = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/** Order flows by the transactions made in them; rebuilt only when the records change, as history rows ask per row. */
const ordersByTransaction = (): Map<string, OrderRecord> => {
  const raw = { payments: rawItem(PAYMENTS_KEY), orders: rawItem(ORDERS_KEY) }
  if (transactionIndex?.payments === raw.payments && transactionIndex.orders === raw.orders) {
    return transactionIndex.index
  }
  const flows = readMap<OrderRecord>(ORDERS_KEY)
  const index = new Map<string, OrderRecord>()
  for (const record of payments.list()) {
    const order = record.copSession ? flows[record.copSession] : undefined
    if (!order) continue
    const txids = record.direction === 'sent' ? [record.fundingTxid, ...(record.refundTxids ?? [])] : [record.claimTxid]
    for (const txid of txids) if (txid && !index.has(txid)) index.set(txid, order)
  }
  transactionIndex = { ...raw, index }
  return index
}

/** The single-use flow already started from `uri`, which scanning it again goes back to. */
export const singleUseOrderFor = (uri: string): OrderRecord | undefined =>
  orders.list().find((record) => record.singleUse && record.uri === uri)

/** The nostr relays router announcements are read from, until the user picks their own. */
export const DEFAULT_RELAYS = ['wss://nos.lol', 'wss://relay.ditto.pub', 'wss://relay.primal.net', 'wss://nostr.wine']

export const getRelays = (): string[] =>
  getStorageItem<string[]>(RELAYS_KEY, DEFAULT_RELAYS, (value) => {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) && parsed.every((relay) => typeof relay === 'string') ? parsed : DEFAULT_RELAYS
  })

export const setRelays = (relays: string[]) => {
  localStorage.setItem(RELAYS_KEY, JSON.stringify(relays))
  changed()
}

/** A relay as typed, as a `wss://` URL: a bare host gets `wss://`; any scheme but `ws` and `wss` is not a relay. */
export const normalizeRelay = (relay: string): string | undefined => {
  const trimmed = relay.trim()
  if (!trimmed || /\s/.test(trimmed)) return undefined
  const [scheme, host] = trimmed.includes('://') ? trimmed.split(/:\/\/(.*)/s) : ['wss', trimmed]
  const bare = (host ?? '').replace(/\/+$/, '')
  if (!bare || (scheme !== 'wss' && scheme !== 'ws')) return undefined
  return `${scheme}://${bare}`
}
