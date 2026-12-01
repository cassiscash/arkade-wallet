/**
 * Drives every Cassis payment this wallet funded to an end, as cassis-wallet's
 * settlement loop does for a payer: an HTLC someone claimed completes the
 * payment (its preimage is the proof), one nobody claimed is refunded once its
 * refund locktime has passed. Received payments nobody completed are marked
 * expired.
 */
import type { Identity, IndexerProvider, RestArkProvider } from '@arkade-os/sdk'
import { consoleError } from '../logs'
import { checkOutgoing, refundVhtlc, vhtlcScript, type ArkadeOperator } from './arkade'
import { errorMessage, unixNow } from './payer'
import { lockedPayments, payments, updateReceived, updateSent, type SentPayment } from './store'

/** A send that failed half-way gets this long to show up at the VHTLC. */
const FUNDING_GRACE_SECS = 10 * 60
/** A received payment still pending this long after its invoice expired is over. */
const RECEIVE_GRACE_SECS = 60 * 60

export interface SettleDeps {
  operator: ArkadeOperator
  identity: Identity
  indexer: IndexerProvider
  ark: Pick<RestArkProvider, 'submitTx' | 'finalizeTx'>
  /** Where refunds land. */
  refundAddress: () => Promise<string>
  now?: () => number
}

export interface SettleOutcome {
  completed: SentPayment[]
  refunded: SentPayment[]
}

const settlePayment = async (deps: SettleDeps, record: SentPayment, outcome: SettleOutcome) => {
  const now = (deps.now ?? unixNow)()
  const hash = record.paymentHash
  if (!record.htlc) return
  const script = vhtlcScript(deps.operator, hash, record.htlc.descriptor)
  const state = await checkOutgoing(deps.indexer, script, hash)
  switch (state.state) {
    case 'claimed': {
      const done = updateSent(hash, (r) => ({
        ...r,
        status: 'completed',
        preimage: state.preimage,
        settledAt: r.settledAt ?? now,
        error: undefined,
      }))
      if (done) outcome.completed.push(done)
      return
    }
    case 'refunded': {
      const done = updateSent(hash, (r) => ({ ...r, status: 'refunded', settledAt: now }))
      if (done) outcome.refunded.push(done)
      return
    }
    case 'unfunded':
      if (record.status === 'funding' && now > record.createdAt + FUNDING_GRACE_SECS) {
        updateSent(hash, (r) => ({ ...r, status: 'failed', htlc: undefined }))
      }
      return
    case 'exited':
      // Only an onchain spend settles it now; the wallet's exit tooling owns that.
      return
    case 'pending': {
      if (record.status === 'funding') updateSent(hash, (r) => ({ ...r, status: 'pending' }))
      // The operator holds the refund against the chain's median time past,
      // which trails the clock: refusals until then are expected, so retry.
      if (now < record.htlc.expiry) return
      const txids = await refundVhtlc({
        operator: deps.operator,
        ark: deps.ark,
        indexer: deps.indexer,
        identity: deps.identity,
        script,
        destinationAddress: await deps.refundAddress(),
      })
      const done = updateSent(hash, (r) => ({
        ...r,
        status: 'refunded',
        refundTxids: [...(r.refundTxids ?? []), ...txids],
        settledAt: now,
      }))
      if (done) outcome.refunded.push(done)
    }
  }
}

/** One pass over every locked payment and pending receipt. Never throws. */
export const settleOnce = async (deps: SettleDeps): Promise<SettleOutcome> => {
  const outcome: SettleOutcome = { completed: [], refunded: [] }
  const now = (deps.now ?? unixNow)()
  for (const record of lockedPayments()) {
    try {
      await settlePayment(deps, record, outcome)
    } catch (err) {
      updateSent(record.paymentHash, (r) => ({ ...r, error: errorMessage(err) }))
      consoleError(err, `cassis: settling payment ${record.paymentHash.slice(0, 8)}`)
    }
  }
  for (const record of payments.list()) {
    if (record.direction === 'received' && record.status === 'pending' && record.expiresAt + RECEIVE_GRACE_SECS < now) {
      updateReceived(record.paymentHash, (r) => ({ ...r, status: 'expired' }))
    }
  }
  return outcome
}

/** Whether anything is left for `settleOnce` to do. */
export const hasUnsettled = (): boolean => lockedPayments().length > 0
