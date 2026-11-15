/**
 * The wallet's Cassis records, in localStorage (so a wallet reset clears them
 * with everything else):
 *
 * - payments it made: the HTLC it funded, journaled before funding so a crash
 *   can never leave money locked without a record to refund it from;
 * - invoices it issued: only the public nonce its preimage derives from (see
 *   `keys.ts`), never the preimage;
 * - Cassis Order Protocol flows: where an order lives and the bearer pair
 *   `(claim, id)` that reopens it.
 */
import { getStorageItem } from '../storage'
import type { ArkadeDescriptor } from './arkade'
import type { Invoice } from './wasm'

const PAYMENTS_KEY = 'cassis_payments'
const INVOICES_KEY = 'cassis_invoices'
const FLOWS_KEY = 'cassis_order_flows'

export type PaymentStatus =
  /** Recorded, funding not confirmed yet. */
  | 'funding'
  /** Funded; neither claimed nor refunded. */
  | 'pending'
  | 'completed'
  | 'refunded'
  /** Never funded: nothing to settle. */
  | 'failed'

export interface PaymentRecord {
  invoice: Invoice
  network: string
  /** HTLC fields, as a cassis `Htlc` carries them. */
  amountMsat: number
  expiry: number
  receiver: string
  descriptor: ArkadeDescriptor
  status: PaymentStatus
  /** Proof of payment, once known. */
  preimage?: string
  fundingTxid?: string
  refundTxid?: string
  error?: string
  createdAt: number
  /** The order flow it was paid in, if any. */
  flowId?: string
}

export type InvoiceStatus = 'pending' | 'claimed' | 'expired'

export interface InvoiceRecord {
  invoice: Invoice
  /** Public input of `invoicePreimage`. */
  nonce: string
  status: InvoiceStatus
  claimTxid?: string
  createdAt: number
  settledAt?: number
  flowId?: string
}

export interface FlowRecord {
  /** The client-generated order id, 128 bits of randomness. */
  id: string
  endpoint: string
  relay?: string
  claim?: string
  name?: string
  createdAt: number
  lastOpenedAt: number
  /** Payment hashes of the invoices paid or issued in this flow. */
  paid: string[]
  issued: string[]
}

const readMap = <T>(key: string): Record<string, T> =>
  getStorageItem<Record<string, T>>(key, {}, (value) => JSON.parse(value) as Record<string, T>)

const writeMap = <T>(key: string, map: Record<string, T>) => localStorage.setItem(key, JSON.stringify(map))

const table = <T>(key: string) => ({
  get: (id: string): T | undefined => readMap<T>(key)[id],
  list: (): T[] => Object.values(readMap<T>(key)),
  /** Throws when storage is unavailable: callers that journal funds must know. */
  put: (id: string, value: T) => writeMap(key, { ...readMap<T>(key), [id]: value }),
  update: (id: string, change: (value: T) => T): T | undefined => {
    const map = readMap<T>(key)
    if (!map[id]) return undefined
    map[id] = change(map[id])
    writeMap(key, map)
    return map[id]
  },
})

/** Keyed by payment hash. */
export const payments = table<PaymentRecord>(PAYMENTS_KEY)
/** Keyed by payment hash. */
export const invoices = table<InvoiceRecord>(INVOICES_KEY)
/** Keyed by `endpoint/id`. */
export const flows = table<FlowRecord>(FLOWS_KEY)

export const flowKey = (endpoint: string, id: string) => `${endpoint}/${id}`
