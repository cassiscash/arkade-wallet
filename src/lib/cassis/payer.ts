/**
 * Paying a Cassis invoice from this wallet's Arkade balance, without routers:
 * the invoice must accept the wallet's own operator.
 *
 * Mirrors `Node::pay` in cassis-core for a route of zero hops: announce the
 * VHTLC with PREPARE_PAYEE, lock it to the payee's target, then COMMIT to the
 * payee until it claims and answers with the preimage. The payment is journaled
 * before it is funded; if the payee never claims, the settlement loop
 * (`settle.ts`) refunds it once it expires.
 */
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import type { IndexerProvider } from '@arkade-os/sdk'
import { sleep as defaultSleep } from '../sleep'
import {
  HtlcError,
  outgoingDescriptor,
  satsForMsat,
  vhtlcAddress,
  vhtlcScript,
  xOnlyTarget,
  type ArkadeOperator,
} from './arkade'
import { isOperatorNetwork } from './network'
import { payments, type PaymentRecord } from './store'
import type { CassisEndpoint, CassisModule, Invoice } from './wasm'

/** Slack the payee gets on top of its own safety margin, as cassis-core's planner gives it. */
const TRANSIT_SLACK_SECS = 60
/** How often a pending COMMIT is asked again. */
const POLL_INTERVAL_MS = 5_000

export const unixNow = () => Math.floor(Date.now() / 1000)

export interface PayerDeps {
  cassis: Pick<CassisModule, 'parseInvoice' | 'defaultIncomingDelta'>
  /** Any endpoint: COMMIT goes out from it. */
  endpoint: Pick<CassisEndpoint, 'hopRequest'>
  operator: ArkadeOperator
  /** Funds the VHTLC. */
  wallet: { send(params: { address: string; amount: number }): Promise<string> }
  /** The wallet's x-only key, hex: the VHTLC sender, who alone can refund. */
  senderPubkey: string
  indexer?: IndexerProvider
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export class InvoiceNotPayable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvoiceNotPayable'
  }
}

/** What the payment screen shows: everything taken from the invoice itself. */
export interface PayableInvoice {
  invoice: Invoice
  /** The invoice network this wallet pays on. */
  network: string
  sats: number
}

/** Parse and check an invoice this wallet can pay, before asking the payer to confirm. */
export const preparePayment = (deps: Pick<PayerDeps, 'cassis' | 'operator' | 'now'>, raw: string): PayableInvoice => {
  let invoice: Invoice
  try {
    invoice = JSON.parse(deps.cassis.parseInvoice(raw)) as Invoice
  } catch (err) {
    throw new InvoiceNotPayable(err instanceof Error ? err.message : String(err))
  }
  const entry = invoice.networks.find((candidate) => isOperatorNetwork(candidate.network, deps.operator.url))
  if (!entry) {
    throw new InvoiceNotPayable(
      `the invoice is payable on ${invoice.networks.map((n) => n.network).join(', ')}, not on this wallet's Arkade server`,
    )
  }
  xOnlyTarget(entry.target)
  if (!invoice.iroh_peer_id) throw new InvoiceNotPayable("the invoice does not name the payee's endpoint")
  const sats = satsForMsat(invoice.amount_msat)
  if (BigInt(sats) < deps.operator.dust) {
    throw new InvoiceNotPayable(`${sats} sats is below the Arkade server's dust limit of ${deps.operator.dust} sats`)
  }
  if (invoice.expires_at <= (deps.now ?? unixNow)()) throw new InvoiceNotPayable('the invoice expired')
  return { invoice, network: entry.network, sats }
}

/**
 * Pay a prepared invoice. Resolves with the preimage, the proof of payment.
 *
 * Rejects before funding for anything that makes the invoice unpayable, and
 * after funding when the payee does not claim; the record then stays pending
 * and the settlement loop refunds it after its expiry.
 */
export const payInvoice = async (
  deps: PayerDeps,
  payable: PayableInvoice,
  options: { flowId?: string; onFunded?: (record: PaymentRecord) => void } = {},
): Promise<string> => {
  const now = deps.now ?? unixNow
  const sleep = deps.sleep ?? defaultSleep
  const { invoice, network, sats } = payable
  const hash = invoice.payment_hash

  const previous = payments.get(hash)
  if (previous?.status === 'completed' && previous.preimage) return previous.preimage
  if (previous && (previous.status === 'pending' || previous.status === 'funding')) {
    throw new InvoiceNotPayable(
      `an earlier payment of this invoice is still locked until ${new Date(previous.expiry * 1000).toLocaleString()}`,
    )
  }

  const entry = invoice.networks.find((candidate) => candidate.network === network)
  if (!entry) throw new InvoiceNotPayable('the invoice has no target on the chosen network')
  const receiver = xOnlyTarget(entry.target)
  const payeeDelta = entry.incoming_delta_secs ?? deps.cassis.defaultIncomingDelta(network)
  const expiry = now() + payeeDelta + TRANSIT_SLACK_SECS
  const descriptor = outgoingDescriptor(deps.operator, deps.senderPubkey, expiry, receiver)
  const script = vhtlcScript(deps.operator, hash, receiver, descriptor)
  const address = vhtlcAddress(deps.operator, script)

  const peer = invoice.iroh_peer_id!
  const relay = invoice.iroh_relay
  const locked = (reason: string) =>
    new Error(
      `${reason}. ${sats} sats stay locked until ${new Date(expiry * 1000).toLocaleTimeString()} and are refunded after that.`,
    )

  // Announce the HTLC before funding anything: the payee may refuse it.
  const prepare = JSON.stringify({
    PreparePayee: {
      payment_hash: hash,
      network,
      expiry,
      ...(invoice.metadata !== undefined ? { metadata: invoice.metadata } : {}),
    },
  })
  try {
    const answer = JSON.parse(await deps.endpoint.hopRequest(peer, relay, prepare)) as {
      PayeePrepared?: { Ok?: null; Err?: string }
    }
    const refusal = answer.PayeePrepared?.Err
    if (refusal) throw new InvoiceNotPayable(`the payee refused the payment: ${refusal}`)
    if (!answer.PayeePrepared || !('Ok' in answer.PayeePrepared)) {
      throw new InvoiceNotPayable(`the payee gave an unexpected answer: ${JSON.stringify(answer)}`)
    }
  } catch (err) {
    if (err instanceof InvoiceNotPayable) throw err
    throw new InvoiceNotPayable(`the payee could not be reached: ${errorMessage(err)}`)
  }

  // Journal next: from here on, money may be locked.
  const record: PaymentRecord = {
    invoice,
    network,
    amountMsat: invoice.amount_msat,
    expiry,
    receiver,
    descriptor,
    status: 'funding',
    createdAt: now(),
    flowId: options.flowId,
  }
  payments.put(hash, record)

  let fundingTxid: string
  try {
    fundingTxid = await deps.wallet.send({ address, amount: sats })
  } catch (err) {
    // A send that failed half-way may still have funded the VHTLC: only call
    // the payment failed once the VHTLC is seen empty. Otherwise the record
    // stays `funding` and the settlement loop finds out.
    const empty = await deps.indexer
      ?.getVtxos({ scripts: [hex.encode(script.pkScript)] })
      .then(({ vtxos }) => (vtxos ?? []).length === 0)
      .catch(() => false)
    payments.update(hash, (r) => ({ ...r, status: empty ? 'failed' : r.status, error: errorMessage(err) }))
    throw err
  }
  const funded = payments.update(hash, (r) => ({ ...r, status: 'pending', fundingTxid })) ?? record
  options.onFunded?.(funded)

  const commit = JSON.stringify({
    Commit: {
      payment_hash: hash,
      network,
      expiry,
      descriptor: { Arkade: descriptor },
      ...(invoice.metadata !== undefined ? { metadata: invoice.metadata } : {}),
    },
  })

  let accepted = false
  for (;;) {
    let response: unknown
    try {
      response = JSON.parse(await deps.endpoint.hopRequest(peer, relay, commit))
    } catch (err) {
      // Once the payee accepted COMMIT the work goes on without us: keep asking.
      if (!accepted) {
        payments.update(hash, (r) => ({ ...r, error: errorMessage(err) }))
        throw locked(`The payee could not be reached: ${errorMessage(err)}`)
      }
      response = 'Pending'
    }
    if (response === 'Pending') {
      accepted = true
    } else {
      const preimage = (response as { Committed?: string }).Committed
      if (typeof preimage === 'string') {
        if (hex.encode(sha256(hex.decode(preimage))) !== hash) throw locked('The payee answered with a wrong preimage')
        payments.update(hash, (r) => ({ ...r, status: 'completed', preimage, error: undefined }))
        return preimage
      }
      const error = (response as { Error?: string }).Error ?? `unexpected answer ${JSON.stringify(response)}`
      payments.update(hash, (r) => ({ ...r, error }))
      throw locked(`The payee did not claim: ${error}`)
    }
    if (now() >= expiry) throw locked('The payee did not claim in time')
    await sleep(POLL_INTERVAL_MS)
  }
}

export const errorMessage = (err: unknown): string =>
  err instanceof HtlcError || err instanceof Error ? err.message : String(err)
