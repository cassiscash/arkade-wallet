/**
 * Drives every Cassis payment this wallet funded to an end, as cassis-core's
 * settlement loop does for a payer: a VHTLC the payee claimed completes the
 * payment (its preimage is the proof), one it did not claim is refunded once
 * its refund locktime has passed. Invoices nobody paid are marked expired.
 */
import type { Identity, IndexerProvider, RestArkProvider } from '@arkade-os/sdk'
import { consoleError } from '../logs'
import { checkOutgoing, refundVhtlc, unspentVtxoAt, vhtlcScript, type ArkadeOperator } from './arkade'
import { errorMessage, unixNow } from './payer'
import { invoices, payments, type PaymentRecord } from './store'

/** A send that failed half-way gets this long to show up at the VHTLC. */
const FUNDING_GRACE_SECS = 10 * 60
/**
 * The operator holds the refund CLTV against the chain's time, which trails the
 * wall clock: wait this long past the expiry before trying, then keep retrying.
 */
const REFUND_LAG_SECS = 2 * 60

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
  completed: PaymentRecord[]
  refunded: PaymentRecord[]
}

const settlePayment = async (deps: SettleDeps, record: PaymentRecord, outcome: SettleOutcome) => {
  const now = (deps.now ?? unixNow)()
  const hash = record.invoice.payment_hash
  const script = vhtlcScript(deps.operator, hash, record.receiver, record.descriptor)
  const state = await checkOutgoing(deps.indexer, script, hash)
  switch (state.state) {
    case 'claimed': {
      const done = payments.update(hash, (r) => ({ ...r, status: 'completed', preimage: state.preimage }))
      if (done) outcome.completed.push(done)
      return
    }
    case 'refunded': {
      const done = payments.update(hash, (r) => ({ ...r, status: 'refunded' }))
      if (done) outcome.refunded.push(done)
      return
    }
    case 'unfunded':
      if (record.status === 'funding' && now > record.createdAt + FUNDING_GRACE_SECS) {
        payments.update(hash, (r) => ({ ...r, status: 'failed' }))
      }
      return
    case 'exited':
      // Only an onchain spend settles it now; the wallet's exit tooling owns that.
      return
    case 'pending': {
      if (record.status === 'funding') payments.update(hash, (r) => ({ ...r, status: 'pending' }))
      if (now < record.expiry + REFUND_LAG_SECS) return
      const vtxo = await unspentVtxoAt(deps.indexer, script)
      const refundTxid = await refundVhtlc({
        operator: deps.operator,
        ark: deps.ark,
        identity: deps.identity,
        script,
        vtxo,
        destinationAddress: await deps.refundAddress(),
      })
      const done = payments.update(hash, (r) => ({ ...r, status: 'refunded', refundTxid }))
      if (done) outcome.refunded.push(done)
    }
  }
}

/** One pass over every unsettled payment and open invoice. Never throws. */
export const settleOnce = async (deps: SettleDeps): Promise<SettleOutcome> => {
  const outcome: SettleOutcome = { completed: [], refunded: [] }
  const now = (deps.now ?? unixNow)()
  for (const record of payments.list()) {
    if (record.status !== 'funding' && record.status !== 'pending') continue
    try {
      await settlePayment(deps, record, outcome)
    } catch (err) {
      payments.update(record.invoice.payment_hash, (r) => ({ ...r, error: errorMessage(err) }))
      consoleError(err, `cassis: settling payment ${record.invoice.payment_hash.slice(0, 8)}`)
    }
  }
  for (const record of invoices.list()) {
    if (record.status === 'pending' && record.invoice.expires_at <= now) {
      invoices.update(record.invoice.payment_hash, (r) => ({ ...r, status: 'expired' }))
    }
  }
  return outcome
}

/** Whether anything is left for `settleOnce` to do. */
export const hasUnsettled = (): boolean =>
  payments.list().some((record) => record.status === 'funding' || record.status === 'pending')
