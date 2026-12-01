/**
 * Paying a Cassis invoice from this wallet's Arkade balance, directly when the
 * invoice accepts the wallet's operator, else over routers.
 *
 * Mirrors `Node::pay_with_route` in cassis-wallet v0.7.0: PREPARE every hop
 * and announce the payee's HTLC with PREPARE_PAYEE, all at once and before
 * anything is funded; lock the first HTLC to what the first hop (or the payee)
 * named; EXECUTE the hops in order, each funding the next HTLC; COMMIT to the
 * payee until it claims and answers with the preimage; then SETTLE, telling
 * the hops the preimage. The payment is journaled before it is funded; if it
 * fails afterwards, the settlement loop (`settle.ts`) refunds it once it
 * expires, unless someone down the route claims it first.
 */
import { hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes } from '@noble/hashes/utils.js'
import type { IndexerProvider } from '@arkade-os/sdk'
import { sleep as defaultSleep } from '../sleep'
import { outgoingDescriptor, satsForMsat, vhtlcAddress, vhtlcScript, xOnlyTarget, type ArkadeOperator } from './arkade'
import { checkRoute, planRoute, type PayRoute } from './routes'
import { payments, routeHop, sentPayment, updateSent, type SentPayment } from './store'
import type {
  CassisEndpoint,
  CassisModule,
  Execute,
  HtlcDescriptor,
  Invoice,
  InvoiceTarget,
  Prepare,
  Response,
} from './wasm'

/** How often a pending EXECUTE or COMMIT is asked again. */
const POLL_INTERVAL_MS = 5_000

export const unixNow = () => Math.floor(Date.now() / 1000)

export const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export class InvoiceNotPayable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvoiceNotPayable'
  }
}

/** What the payment screen shows: everything taken from the invoice itself, never the page it came with. */
export interface PaymentOffer {
  invoice: Invoice
  sats: number
  /** The payee's key (iroh id). */
  payee: string
  /** Whether it is payable on the wallet's own network, without a route. */
  direct: boolean
  /** Whether it is payable on other networks too, over a route. */
  routed: boolean
}

export interface OfferDeps {
  cassis: Pick<CassisModule, 'parseInvoice'>
  /** The wallet's own network. */
  network: string
  /** The wallet's payee endpoint id: it cannot pay its own invoices. */
  ownPayee?: string
  now?: () => number
}

/** Parse and check an invoice before showing the payment screen. */
export const readOffer = (deps: OfferDeps, raw: unknown): PaymentOffer => {
  let invoice: Invoice
  try {
    invoice = JSON.parse(deps.cassis.parseInvoice(typeof raw === 'string' ? raw : JSON.stringify(raw))) as Invoice
  } catch (err) {
    throw new InvoiceNotPayable(errorMessage(err))
  }
  if (!invoice.payee) throw new InvoiceNotPayable('the invoice does not name its payee')
  if (deps.ownPayee && invoice.payee === deps.ownPayee) {
    // The payer and payee records both key on the payment hash.
    throw new InvoiceNotPayable('this wallet issued the invoice and cannot pay itself')
  }
  if (!invoice.iroh_peer_id) throw new InvoiceNotPayable("the invoice does not name the payee's endpoint")
  if (invoice.expires_at <= (deps.now ?? unixNow)()) throw new InvoiceNotPayable('the invoice expired')
  const networks = invoice.networks.map((entry) => entry.network)
  return {
    invoice,
    sats: satsForMsat(invoice.amount_msat),
    payee: invoice.payee,
    direct: networks.includes(deps.network),
    routed: networks.some((network) => network !== deps.network),
  }
}

/** The steps of a payment attempt, in order. */
export type PayPhase =
  /** Hops and the payee were asked to reserve: nothing is funded, so another route can be tried. */
  | 'prepare'
  /** Funding the first HTLC failed: nothing stays locked. */
  | 'fund'
  /** A hop failed to forward: the HTLCs up to it stay locked, and claimable, until they expire. */
  | 'execute'
  /** The payee did not claim: every HTLC stays locked until it expires. */
  | 'commit'

export class PayError extends Error {
  constructor(
    readonly phase: PayPhase,
    message: string,
    /** The hop the attempt failed at, when a hop is to blame. */
    readonly hop?: { index: number; node: string; from: string; to: string },
  ) {
    super(message)
    this.name = 'PayError'
  }
}

export interface PayerDeps {
  cassis: Pick<CassisModule, 'planRoute' | 'defaultIncomingDelta'>
  /** Any endpoint: requests go out from it. */
  endpoint: Pick<CassisEndpoint, 'hopRequest'>
  operator: ArkadeOperator
  /** The wallet's own network. */
  network: string
  /** Locks `amount` sats at `address`, from coins lasting until `lastingUntil`; returns the transaction. */
  fund(params: { address: string; amount: number; lastingUntil: number }): Promise<string>
  /** The wallet's x-only key, hex: the HTLC sender, who alone can refund. */
  senderPubkey: string
  indexer?: IndexerProvider
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface PayNotes {
  /** Who it is paid to, as the order server called itself. */
  peer?: string
  copSession?: string
  /** Called once the first HTLC is funded. */
  onFunded?: (record: SentPayment) => void
}

type Reply = { ok: true; response: Response } | { ok: false; error: string }

const ask = async (deps: PayerDeps, peer: string, relay: string | undefined, request: unknown): Promise<Reply> => {
  try {
    const answer = await deps.endpoint.hopRequest(peer, relay, JSON.stringify(request))
    return { ok: true, response: JSON.parse(answer) as Response }
  } catch (err) {
    return { ok: false, error: errorMessage(err) }
  }
}

/** Human-readable account of a reply that was not the expected one. */
const unexpected = (reply: Reply): string => {
  if (!reply.ok) return reply.error
  const error = (reply.response as { Error?: unknown }).Error
  return typeof error === 'string' ? error : `unexpected answer ${JSON.stringify(reply.response)}`
}

const failReason = (reason: unknown): string => {
  if (typeof reason === 'object' && reason !== null && 'OutgoingFundingRefused' in reason) {
    return `the outgoing network refused to fund the HTLC: ${String((reason as { OutgoingFundingRefused: unknown }).OutgoingFundingRefused)}`
  }
  const reasons: Record<string, string> = {
    NetworkUnavailable: 'a network of the hop is not open',
    IncomingRejected: 'the incoming HTLC was rejected',
    ExpiredWhileVerifying: 'the outgoing expiry passed while verifying the incoming HTLC',
    InvalidOutgoingTarget: 'the outgoing target is not valid for its network',
    JournalingFailed: 'the router could not journal the hop, so it did not fund it',
    InterruptedWhileFunding: 'interrupted while funding',
    PreimageNotReceived: 'no preimage came back: refunded',
    ClaimFailed: 'the incoming HTLC could not be claimed in time',
  }
  return typeof reason === 'string' ? (reasons[reason] ?? reason) : JSON.stringify(reason)
}

/**
 * Send `request` to `peer` again and again while it answers `Pending`, until
 * `deadline` (unix seconds). Once the peer accepted the request, connection
 * failures are retried too: the work goes on without us.
 */
const askUntilDone = async (
  deps: PayerDeps,
  peer: string,
  relay: string | undefined,
  request: unknown,
  deadline: number,
): Promise<Reply> => {
  const now = deps.now ?? unixNow
  const sleep = deps.sleep ?? defaultSleep
  let accepted = false
  for (;;) {
    const reply = await ask(deps, peer, relay, request)
    if (reply.ok && reply.response === 'Pending') accepted = true
    else if (reply.ok || !accepted) return reply
    if (now() >= deadline) return { ok: false, error: 'still pending at its deadline' }
    await sleep(POLL_INTERVAL_MS)
  }
}

/** Whether `invoice` can be paid: its preimage when this wallet already paid it. */
const checkPayable = (invoice: Invoice): string | undefined => {
  const previous = payments.get(invoice.payment_hash)
  if (!previous) return undefined
  if (previous.direction === 'received') throw new InvoiceNotPayable('this wallet was paid this invoice')
  if (previous.status === 'completed' && previous.preimage) return previous.preimage
  if (previous.status === 'funding' || previous.status === 'pending' || previous.htlc) {
    throw new InvoiceNotPayable(
      `coins were already locked to pay this invoice until ${new Date((previous.htlc?.expiry ?? previous.expiresAt) * 1000).toLocaleString()}, so it cannot be paid again`,
    )
  }
  return undefined
}

/**
 * Pay `invoice` over `route` (as a `RouteFinder` found it). Its legs are
 * planned again from now. Resolves with the preimage, the proof of payment.
 *
 * Rejects with an `InvoiceNotPayable` for a payment that could not start, and a
 * `PayError` once it had a route: its phase says what stays locked.
 */
export const payWithRoute = async (
  deps: PayerDeps,
  invoice: Invoice,
  route: PayRoute,
  notes: PayNotes = {},
): Promise<string> => {
  const now = deps.now ?? unixNow
  const hash = invoice.payment_hash
  const paid = checkPayable(invoice)
  if (paid) return paid
  try {
    checkRoute(route, invoice, deps.network)
  } catch (err) {
    throw new InvoiceNotPayable(errorMessage(err))
  }
  const { hops, network: payeeNetwork } = route
  const payeeTarget = invoice.networks.find((entry) => entry.network === payeeNetwork)
  if (!payeeTarget) throw new InvoiceNotPayable('the invoice has no target for the chosen network')
  // PREPARE and COMMIT go to the gateway when there is one: it is paid in the payee's place.
  const payee = { peer: invoice.iroh_peer_id!, relay: invoice.iroh_relay }
  const plan = planRoute(deps.cassis, invoice, hops, payeeNetwork, now())
  const firstSats = satsForMsat(plan.amounts[0])
  if (BigInt(firstSats) < deps.operator.dust) {
    throw new InvoiceNotPayable(
      `${firstSats} sats is below the Arkade server's dust limit of ${deps.operator.dust} sats`,
    )
  }
  const prepares: Prepare[] = hops.map((hop, i) => ({
    payment_hash: hash,
    operation_id: hex.encode(randomBytes(16)),
    amount_msat: plan.amounts[i],
    outgoing_amount_msat: plan.amounts[i + 1],
    incoming_network: hop.from,
    outgoing_network: hop.to,
    incoming_expiry: plan.expiries[i],
    outgoing_expiry: plan.expiries[i + 1],
  }))
  const failedHop = (i: number) => ({ index: i, node: hops[i].node_pubkey, from: hops[i].from, to: hops[i].to })
  const hopPeer = (i: number) => ({ peer: hops[i].iroh_peer_id.trim(), relay: hops[i].iroh_relay ?? undefined })
  const discard = (from: number) =>
    Promise.all(
      prepares.slice(from).map((prepare, j) => {
        const { peer, relay } = hopPeer(from + j)
        return ask(deps, peer, relay, {
          Discard: { payment_hash: hash, operation_id: prepare.operation_id },
        })
      }),
    )
  const routeHops = hops.map(routeHop)
  const failed = (phase: PayPhase, message: string, hop?: number) => {
    const at = hop === undefined ? undefined : failedHop(hop)
    if (phase === 'prepare' || phase === 'fund') {
      // Nothing is locked: record why, so an attempt over another route routes around the hop.
      const previous = sentPayment(hash)
      payments.put(hash, {
        ...baseRecord(),
        status: 'failed',
        error: message,
        failedHop: hop,
        hopError: hop === undefined ? undefined : message,
        failedHops: [...(previous?.failedHops ?? []), ...(hop === undefined ? [] : [routeHops[hop]])],
      })
    } else {
      updateSent(hash, (r) => ({
        ...r,
        error: message,
        ...(hop === undefined ? {} : { failedHop: hop, hopError: message }),
      }))
    }
    return new PayError(phase, message, at)
  }
  const baseRecord = (): SentPayment => ({
    direction: 'sent',
    paymentHash: hash,
    amountMsat: invoice.amount_msat,
    description: invoice.description ?? undefined,
    peer: notes.peer,
    copSession: notes.copSession,
    status: 'funding',
    invoice,
    route: routeHops,
    createdAt: now(),
    expiresAt: invoice.expires_at,
    failedHops: sentPayment(hash)?.failedHops ?? [],
  })

  // PREPARE every hop, and the payee, at once. All replies are awaited, so
  // every hop that might hold a reservation is known when aborting.
  const payeeExpiry = plan.expiries[hops.length]
  const [replies, payeeReply] = await Promise.all([
    Promise.all(prepares.map((prepare, i) => ask(deps, hopPeer(i).peer, hopPeer(i).relay, { Prepare: prepare }))),
    ask(deps, payee.peer, payee.relay, {
      PreparePayee: {
        payment_hash: hash,
        network: payeeNetwork,
        expiry: payeeExpiry,
        metadata: invoice.metadata ?? null,
      },
    }),
  ])
  const targets: InvoiceTarget[] = []
  for (const [i, reply] of replies.entries()) {
    const prepared = reply.ok
      ? (reply.response as { Prepared?: { Ok?: InvoiceTarget; Err?: string } }).Prepared
      : undefined
    if (prepared?.Ok) {
      targets.push(prepared.Ok)
      continue
    }
    await discard(0)
    const reason = prepared?.Err !== undefined ? `refused: ${prepared.Err}` : unexpected(reply)
    throw failed('prepare', `hop ${i + 1} ${reason}`, i)
  }
  const payeePrepared = payeeReply.ok
    ? (payeeReply.response as { PayeePrepared?: { Ok?: null; Err?: string } }).PayeePrepared
    : undefined
  if (!payeePrepared || !('Ok' in payeePrepared)) {
    await discard(0)
    throw failed(
      'prepare',
      payeePrepared?.Err !== undefined
        ? `the payee refused: ${payeePrepared.Err}`
        : `the payee: ${unexpected(payeeReply)}`,
    )
  }
  targets.push({ network: payeeTarget.network, target: payeeTarget.target })

  // The first HTLC is on the wallet's own operator.
  let receiver: string
  try {
    if (targets[0].network !== deps.network) throw new Error(`the first HTLC is on ${targets[0].network}`)
    receiver = xOnlyTarget(targets[0].target)
  } catch (err) {
    await discard(0)
    throw failed(
      'prepare',
      `cannot lock to ${hops.length ? 'hop 1' : 'the payee'}: ${errorMessage(err)}`,
      hops.length ? 0 : undefined,
    )
  }
  const expiry = plan.expiries[0]
  const descriptor = outgoingDescriptor(deps.operator, deps.senderPubkey, expiry, receiver)
  const script = vhtlcScript(deps.operator, hash, descriptor)
  const address = vhtlcAddress(deps.operator, script)

  // Journal next: from here on, money may be locked.
  const htlc = { network: deps.network, amountMsat: plan.amounts[0], expiry, descriptor }
  payments.put(hash, { ...baseRecord(), htlc })

  let fundingTxid: string
  try {
    // The HTLC must be over well before its coins' batch expires.
    fundingTxid = await deps.fund({ address, amount: firstSats, lastingUntil: expiry + deps.operator.sweepMarginSecs })
  } catch (err) {
    // A send that failed half-way may still have funded the VHTLC: only call
    // the payment failed once the VHTLC is seen empty. Otherwise the record
    // stays `funding` and the settlement loop finds out.
    const empty = await deps.indexer
      ?.getVtxos({ scripts: [hex.encode(script.pkScript)] })
      .then(({ vtxos }) => (vtxos ?? []).length === 0)
      .catch(() => false)
    await discard(0)
    const message = `cannot lock ${firstSats} sats: ${errorMessage(err)}`
    if (empty) throw failed('fund', message)
    updateSent(hash, (r) => ({ ...r, error: message }))
    throw new PayError('fund', message)
  }
  const funded = updateSent(hash, (r) => ({ ...r, status: 'pending', fundingTxid }))
  if (funded) notes.onFunded?.(funded)
  const locked = (reason: string) =>
    `${reason}. ${firstSats} sats stay locked until ${new Date(expiry * 1000).toLocaleString()} and are refunded after that, unless the payment goes through first.`

  let incoming: HtlcDescriptor = { Arkade: descriptor }
  for (const [i, prepare] of prepares.entries()) {
    const execute: Execute = {
      payment_hash: hash,
      operation_id: prepare.operation_id,
      incoming_descriptor: incoming,
      outgoing_target: targets[i + 1],
    }
    const reply = await askUntilDone(
      deps,
      hopPeer(i).peer,
      hopPeer(i).relay,
      { Execute: execute },
      prepare.outgoing_expiry,
    )
    const executed = reply.ok ? (reply.response as { Executed?: HtlcDescriptor }).Executed : undefined
    if (executed) {
      incoming = executed
      continue
    }
    await discard(i)
    const hopFailed = reply.ok ? (reply.response as { HopFailed?: unknown }).HopFailed : undefined
    const error = hopFailed !== undefined ? failReason(hopFailed) : unexpected(reply)
    throw failed('execute', locked(`Hop ${i + 1} failed: ${error}`), i)
  }

  const commit = {
    payment_hash: hash,
    network: payeeNetwork,
    expiry: payeeExpiry,
    descriptor: incoming,
    metadata: invoice.metadata ?? null,
  }
  const reply = await askUntilDone(deps, payee.peer, payee.relay, { Commit: commit }, commit.expiry)
  const preimage = reply.ok ? (reply.response as { Committed?: string }).Committed : undefined
  if (typeof preimage !== 'string') throw failed('commit', locked(`The payee did not claim: ${unexpected(reply)}`))
  if (hex.encode(sha256(hex.decode(preimage))) !== hash) {
    throw failed('commit', locked('The payee answered with a wrong preimage'))
  }
  updateSent(hash, (r) => ({ ...r, status: 'completed', preimage, settledAt: now(), error: undefined }))

  // Let every hop claim right away instead of waiting to observe the
  // preimage downstream. In the background: the payment is done.
  void Promise.all(
    prepares.map((prepare, i) =>
      ask(deps, hopPeer(i).peer, hopPeer(i).relay, { Settle: { operation_id: prepare.operation_id, preimage } }),
    ),
  )
  return preimage
}
