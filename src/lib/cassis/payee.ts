/**
 * Receiving Cassis payments on this wallet's Arkade operator.
 *
 * Mirrors the payee role of cassis-wallet v0.7.0 with a preimage releaser, as
 * caskade runs it: an invoice is signed by the wallet's payee endpoint, names
 * the wallet's x-only key as the VHTLC receiver and that endpoint as where
 * PREPARE_PAYEE and COMMIT go, and carries its terms in its metadata (see
 * `invoice.ts`). On COMMIT the wallet derives the preimage from the metadata,
 * verifies the VHTLC the payer (or the last router) funded, claims it, and
 * answers with the preimage.
 *
 * COMMITs are only answered while the app is open: a payer that cannot reach
 * the payee in time is refunded after expiry.
 */
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Identity, IndexerProvider, RestArkProvider } from '@arkade-os/sdk'
import { sleep as defaultSleep } from '../sleep'
import {
  HtlcError,
  arkadeDescriptor,
  claimVhtlc,
  satsForMsat,
  verifyIncoming,
  vhtlcScript,
  type ArkadeOperator,
} from './arkade'
import { issueTerms, openTerms, type Terms } from './invoice'
import { errorMessage, unixNow } from './payer'
import { payments, updateReceived, type ReceivedPayment } from './store'
import type { CassisModule, Commit, Invoice, PreparePayee } from './wasm'

/** How long COMMIT works before answering `Pending`. */
const INLINE_WAIT_MS = 5_000
/** How often a VHTLC that is not funded yet is checked again. */
const VERIFY_RETRY_MS = 5_000

export interface PayeeDeps {
  cassis: Pick<CassisModule, 'defaultIncomingDelta'>
  operator: ArkadeOperator
  /** The wallet's own network id (see `networkIdForOperator`). */
  network: string
  identity: Identity
  /** Key of every invoice preimage (see `keys.ts`). */
  invoiceSecret: Uint8Array
  /** The wallet's x-only key, hex: the VHTLC receiver. */
  receiverPubkey: string
  /** The payee endpoint: its id goes in invoices, and it signs them. */
  endpoint: {
    id: string
    homeRelay(): Promise<string | undefined>
    signInvoice(json: string): string
  }
  indexer: IndexerProvider
  ark: Pick<RestArkProvider, 'submitTx' | 'finalizeTx'>
  /** Where claimed sats land. */
  claimAddress: () => Promise<string>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onClaimed?: (record: ReceivedPayment) => void
}

export interface InvoiceParams extends Terms {
  /** The order flow it is issued in: the history keeps it with the payment. */
  copSession?: string
  /** Record it in the history now, rather than once a payer commits. */
  record?: boolean
}

/** Issue an invoice payable on the wallet's operator. */
export const createInvoice = async (deps: PayeeDeps, params: InvoiceParams): Promise<Invoice> => {
  const now = (deps.now ?? unixNow)()
  if (!Number.isSafeInteger(params.amountMsat) || params.amountMsat <= 0) {
    throw new Error('invoice amount must be positive')
  }
  if (BigInt(satsForMsat(params.amountMsat)) < deps.operator.dust) {
    throw new Error(`invoices below the dust limit of ${deps.operator.dust} sats cannot be paid on Arkade`)
  }
  if (params.expiresAt <= now) throw new Error('invoice expiry must be in the future')
  const { metadata, preimage } = issueTerms(deps.invoiceSecret, params)
  const unsigned: Invoice = {
    payment_hash: hex.encode(sha256(preimage)),
    amount_msat: params.amountMsat,
    expires_at: params.expiresAt,
    networks: [
      {
        network: deps.network,
        target: deps.receiverPubkey,
        incoming_delta_secs: deps.cassis.defaultIncomingDelta(deps.network),
      },
    ],
    description: params.memo ?? null,
    metadata,
    iroh_peer_id: deps.endpoint.id,
    payee: deps.endpoint.id,
  }
  const relay = await deps.endpoint.homeRelay()
  if (relay) unsigned.iroh_relay = relay
  // A direct invoice is signed by the payee endpoint key the invoice names.
  const invoice = JSON.parse(deps.endpoint.signInvoice(JSON.stringify(unsigned))) as Invoice
  if (invoice.payment_hash !== unsigned.payment_hash) throw new Error('the endpoint signed another invoice')
  if (params.record) record(invoice.payment_hash, params, now, invoice, params.copSession)
  return invoice
}

/** Note in the history that a payment is coming in, once. The claim settles it. */
const record = (hash: string, terms: Terms, now: number, invoice?: Invoice, copSession?: string) => {
  if (payments.get(hash)) return
  payments.put(hash, {
    direction: 'received',
    paymentHash: hash,
    amountMsat: terms.amountMsat,
    description: terms.memo,
    peer: terms.peer,
    note: terms.note,
    copSession,
    status: 'pending',
    invoice,
    createdAt: now,
    expiresAt: terms.expiresAt,
  })
}

type CommitState = { kind: 'claiming' } | { kind: 'failed'; reason: string }

/**
 * The preimage and terms of the payment `request` announces, and the time its
 * claim must start by, as cassis-wallet checks them. Throws why not.
 */
const expected = (deps: PayeeDeps, request: PreparePayee | Commit) => {
  const now = (deps.now ?? unixNow)()
  if (request.network !== deps.network) throw new Error(`this wallet is not paid on ${request.network}`)
  const opened = openTerms(deps.invoiceSecret, request.payment_hash, request.metadata, now)
  if (!opened) throw new Error('the payment is not expected')
  const previous = payments.get(request.payment_hash)
  if (previous?.direction === 'received' && previous.status === 'completed') throw new Error('invoice already paid')
  if (previous?.direction === 'sent') throw new Error('this wallet pays this invoice')
  const claimBy = request.expiry - deps.cassis.defaultIncomingDelta(deps.network)
  if (claimBy <= now) throw new Error('HTLC expires too soon to claim it')
  return { ...opened, claimBy }
}

/**
 * Answers `cassis-hop` requests as a payee: PREPARE_PAYEE and COMMIT only,
 * since this wallet does not route. Hand it to `CassisEndpoint.serve`.
 */
export const payeeHandler = (deps: PayeeDeps) => {
  const commits = new Map<string, CommitState>()
  const preimages = new Map<string, string>()

  const prepare = (request: PreparePayee): unknown => {
    try {
      expected(deps, request)
      return { PayeePrepared: { Ok: null } }
    } catch (err) {
      return { PayeePrepared: { Err: errorMessage(err) } }
    }
  }

  const claim = async (commit: Commit) => {
    const hash = commit.payment_hash
    try {
      preimages.set(hash, await tryClaim(deps, commit))
      commits.delete(hash)
    } catch (err) {
      commits.set(hash, { kind: 'failed', reason: errorMessage(err) })
    }
  }

  const onCommit = async (commit: Commit): Promise<unknown> => {
    const hash = commit.payment_hash
    const known = preimages.get(hash)
    if (known) return { Committed: known }
    if (!commits.has(hash)) {
      try {
        // Refuse right away what was never this wallet's to claim.
        expected(deps, commit)
      } catch (err) {
        return { Error: errorMessage(err) }
      }
      commits.set(hash, { kind: 'claiming' })
      void claim(commit)
    }
    // Answer right away when claiming is quick.
    const deadline = Date.now() + INLINE_WAIT_MS
    for (;;) {
      const preimage = preimages.get(hash)
      if (preimage) return { Committed: preimage }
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
    const parsed = JSON.parse(request) as { PreparePayee?: PreparePayee; Commit?: Commit }
    const response = parsed.PreparePayee
      ? prepare(parsed.PreparePayee)
      : parsed.Commit
        ? await onCommit(parsed.Commit)
        : { Error: 'this wallet does not route payments' }
    return JSON.stringify(response)
  }
}

/** Verify and claim the HTLC of `commit`; resolves with the preimage. */
const tryClaim = async (deps: PayeeDeps, commit: Commit): Promise<string> => {
  const now = deps.now ?? unixNow
  const sleep = deps.sleep ?? defaultSleep
  const hash = commit.payment_hash
  const { preimage, terms, claimBy } = expected(deps, commit)
  record(hash, terms, now())
  const descriptor = arkadeDescriptor(commit.descriptor)
  if (descriptor.target !== deps.receiverPubkey) throw new Error('HTLC is not addressed to this wallet')
  const script = vhtlcScript(deps.operator, hash, descriptor)

  let vtxo
  for (;;) {
    try {
      vtxo = await verifyIncoming({
        operator: deps.operator,
        indexer: deps.indexer,
        script,
        amountMsat: terms.amountMsat,
        expiry: commit.expiry,
      })
      break
    } catch (err) {
      if (!(err instanceof HtlcError && err.notYet) || now() >= claimBy) throw err
      await sleep(VERIFY_RETRY_MS)
    }
  }
  const claimTxid = await claimVhtlc({
    operator: deps.operator,
    ark: deps.ark,
    identity: deps.identity,
    script,
    vtxo,
    preimage,
    destinationAddress: await deps.claimAddress(),
  })
  const claimed = updateReceived(hash, (r) => ({
    ...r,
    status: 'completed',
    claimTxid,
    settledAt: now(),
    error: undefined,
  }))
  if (claimed) deps.onClaimed?.(claimed)
  return hex.encode(preimage)
}
