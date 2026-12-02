import { beforeEach, describe, expect, it } from 'vitest'
import { orderOfTransaction, orders, payments, type OrderRecord } from '../../../lib/cassis/store'
import type { Invoice } from '../../../lib/cassis/wasm'

const order: OrderRecord = {
  session: 's1',
  uri: `cop://${'ab'.repeat(32)}`,
  name: 'Luigi',
  singleUse: false,
  createdAt: 1,
  lastOpenedAt: 1,
  paid: [],
  issued: [],
}

const base = { amountMsat: 1000, createdAt: 1, expiresAt: 2 }

describe('cassis records', () => {
  beforeEach(() => {
    localStorage.clear()
    orders.put(order.session, order)
    payments.put('h1', {
      ...base,
      direction: 'sent',
      paymentHash: 'h1',
      status: 'refunded',
      invoice: {} as Invoice,
      route: [],
      failedHops: [],
      copSession: 's1',
      fundingTxid: 'lock',
      refundTxids: ['refund'],
    })
    payments.put('h2', {
      ...base,
      direction: 'received',
      paymentHash: 'h2',
      status: 'completed',
      claimTxid: 'claim',
      copSession: 's1',
    })
    payments.put('h3', { ...base, direction: 'received', paymentHash: 'h3', status: 'completed', claimTxid: 'portal' })
  })

  it('finds the order a transaction was made in: a lock, its refund, or a claim', () => {
    expect(orderOfTransaction('lock')?.name).toBe('Luigi')
    expect(orderOfTransaction('refund')?.session).toBe('s1')
    expect(orderOfTransaction('claim')?.session).toBe('s1')
  })

  it('finds none for payments made outside an order, or other transactions', () => {
    expect(orderOfTransaction('portal')).toBeUndefined()
    expect(orderOfTransaction('other')).toBeUndefined()
    expect(orderOfTransaction('')).toBeUndefined()
  })

  it('sees payments recorded after it was last asked', () => {
    expect(orderOfTransaction('later')).toBeUndefined()
    payments.put('h4', {
      ...base,
      direction: 'received',
      paymentHash: 'h4',
      status: 'completed',
      claimTxid: 'later',
      copSession: 's1',
    })
    expect(orderOfTransaction('later')?.session).toBe('s1')
  })
})
