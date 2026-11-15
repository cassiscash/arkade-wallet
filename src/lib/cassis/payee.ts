/**
 * Receiving Cassis payments on this wallet's Arkade operator.
 *
 * Mirrors the payee role of cassis-core (`node/payee.rs`): an invoice names
 * the wallet's x-only key as the VHTLC receiver and its iroh endpoint as
 * where COMMIT goes; on COMMIT the wallet verifies the VHTLC the payer funded
 * and claims it, revealing the preimage, which it answers with.
 *
 * The preimage is derived from the wallet key and a public nonce, so no
 * secret is ever stored. COMMITs are only answered while the app is open:
 * a payer that cannot reach the payee in time is refunded after expiry.
 */
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import type { Identity, IndexerProvider, RestArkProvider } from '@arkade-os/sdk'
import { sleep as defaultSleep } from '../sleep'
import {
  HtlcError,
  arkadeDescriptor,
  checkTimelocks,
  claimVhtlc,
  satsForMsat,
  unspentVtxoAt,
  vhtlcScript,
  xOnlyTarget,
  type ArkadeOperator,
} from './arkade'
import { invoicePreimage, type DeterministicSigner } from './keys'
import { errorMessage, unixNow } from './payer'
import { invoices, type InvoiceRecord } from './store'
import type { CassisModule, Commit, Invoice } from './wasm'

/** How long COMMIT works before answering `Pending`. */
const INLINE_WAIT_MS = 5_000
/** How often a VHTLC that is not funded yet is checked again. */
const VERIFY_RETRY_MS = 5_000

export interface PayeeDeps {
  cassis: Pick<CassisModule, 'defaultIncomingDelta'>
  operator: ArkadeOperator
  /** The wallet's own network id (see `networkIdForOperator`). */
  networkId: string
  identity: Identity & DeterministicSigner
  /** The wallet's x-only key, hex: the VHTLC receiver. */
  receiverPubkey: string
  /** The payee endpoint: its id goes in invoices. */
  endpoint: { id: string; homeRelay(): Promise<string | undefined> }
  indexer: IndexerProvider
  ark: Pick<RestArkProvider, 'submitTx' | 'finalizeTx'>
  /** Where claimed sats land. */
  claimAddress: () => Promise<string>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onClaimed?: (record: InvoiceRecord) => void
}

/** Issue an invoice payable on the wallet's operator and record it. */
export const createInvoice = async (
  deps: PayeeDeps,
  params: { amountMsat: number; description?: string; expiresAt: number; flowId?: string },
): Promise<Invoice> => {
  const now = (deps.now ?? unixNow)()
  if (!Number.isSafeInteger(params.amountMsat) || params.amountMsat <= 0) {
    throw new Error('invoice amount must be positive')
  }
  if (BigInt(satsForMsat(params.amountMsat)) < deps.operator.dust) {
    throw new Error(`invoices below the dust limit of ${deps.operator.dust} sats cannot be paid on Arkade`)
  }
  if (params.expiresAt <= now) throw new Error('invoice expiry must be in the future')
  const nonce = hex.encode(randomBytes(16))
  const preimage = await invoicePreimage(deps.identity, nonce)
  const invoice: Invoice = {
    payment_hash: hex.encode(sha256(preimage)),
    amount_msat: params.amountMsat,
    payee: deps.receiverPubkey,
    expires_at: params.expiresAt,
    networks: [
      {
        network: deps.networkId,
        target: { XOnlyPubKey: deps.receiverPubkey },
        incoming_delta_secs: deps.cassis.defaultIncomingDelta(deps.networkId),
      },
    ],
    description: params.description ?? null,
    autocommit: false,
    iroh_peer_id: deps.endpoint.id,
  }
  const relay = await deps.endpoint.homeRelay()
  if (relay) invoice.iroh_relay = relay
  invoices.put(invoice.payment_hash, { invoice, nonce, status: 'pending', createdAt: now, flowId: params.flowId })
  return invoice
}

type CommitState = { kind: 'claiming' } | { kind: 'failed'; reason: string }

/**
 * Answers `cassis-hop` requests as a payee: COMMIT only, since this wallet
 * does not route. Hand it to `CassisEndpoint.serveHop`.
 */
export const payeeHandler = (deps: PayeeDeps) => {
  const commits = new Map<string, CommitState>()

  const claim = async (commit: Commit) => {
    const hash = commit.payment_hash
    try {
      await tryClaim(deps, commit)
      commits.delete(hash)
    } catch (err) {
      commits.set(hash, { kind: 'failed', reason: errorMessage(err) })
    }
  }

  const onCommit = async (commit: Commit): Promise<unknown> => {
    const hash = commit.payment_hash
    if (!commits.has(hash)) {
      commits.set(hash, { kind: 'claiming' })
      void claim(commit)
    }
    // Answer right away when claiming is quick.
    const deadline = Date.now() + INLINE_WAIT_MS
    for (;;) {
      const record = invoices.get(hash)
      if (record?.status === 'claimed') {
        return { Committed: hex.encode(await invoicePreimage(deps.identity, record.nonce)) }
      }
      const state = commits.get(hash)
      if (state?.kind === 'failed') {
        // Reported once; a corrected COMMIT may start over.
        commits.delete(hash)
        return { Error: state.reason }
      }
      if (Date.now() >= deadline) return 'Pending'
      // A real timer, always: the claim may be waiting on one itself.
      await defaultSleep(50)
    }
  }

  return async (request: string): Promise<string> => {
    const parsed = JSON.parse(request) as { Commit?: Commit }
    const response = parsed.Commit ? await onCommit(parsed.Commit) : { Error: 'this wallet does not route payments' }
    return JSON.stringify(response)
  }
}

const tryClaim = async (deps: PayeeDeps, commit: Commit) => {
  const now = deps.now ?? unixNow
  const sleep = deps.sleep ?? defaultSleep
  const hash = commit.payment_hash
  const record = invoices.get(hash)
  if (!record) throw new Error('unknown invoice')
  if (record.status === 'claimed') return
  if (record.status === 'expired' || record.invoice.expires_at <= now()) throw new Error('invoice expired')
  const entry = record.invoice.networks.find((candidate) => candidate.network === commit.network)
  if (!entry) throw new Error(`invoice is not payable on ${commit.network}`)
  const receiver = xOnlyTarget(entry.target)
  if (receiver !== deps.receiverPubkey) throw new Error('HTLC is not addressed to this wallet')
  const delta = entry.incoming_delta_secs ?? deps.cassis.defaultIncomingDelta(commit.network)
  // The claim itself must land before the HTLC can be refunded.
  const claimBy = commit.expiry - delta
  if (claimBy <= now()) throw new Error('HTLC expires too soon to claim it')

  const descriptor = arkadeDescriptor(commit.descriptor)
  const script = vhtlcScript(deps.operator, hash, receiver, descriptor)
  checkTimelocks(deps.operator, script)
  if (descriptor.refund_locktime < commit.expiry) throw new Error('refund opens before the expiry')

  let vtxo
  for (;;) {
    try {
      vtxo = await unspentVtxoAt(deps.indexer, script)
      break
    } catch (err) {
      if (!(err instanceof HtlcError && err.notYet) || now() >= claimBy) throw err
      await sleep(VERIFY_RETRY_MS)
    }
  }
  if (vtxo.value < satsForMsat(record.invoice.amount_msat)) throw new Error('VHTLC is worth less than the invoice')

  const preimage = await invoicePreimage(deps.identity, record.nonce)
  if (hex.encode(sha256(preimage)) !== hash) throw new Error('preimage does not match the invoice')
  const claimTxid = await claimVhtlc({
    operator: deps.operator,
    ark: deps.ark,
    identity: deps.identity,
    script,
    vtxo,
    preimage,
    destinationAddress: await deps.claimAddress(),
  })
  const claimed = invoices.update(hash, (r) => ({ ...r, status: 'claimed', claimTxid, settledAt: now() }))
  if (claimed) deps.onClaimed?.(claimed)
}

/** Invoices someone may still pay: the payee endpoint must be up for them. */
export const openInvoices = (now = unixNow()): InvoiceRecord[] =>
  invoices.list().filter((record) => record.status === 'pending' && record.invoice.expires_at > now)
