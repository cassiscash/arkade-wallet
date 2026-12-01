// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  Portal,
  amountOf,
  linkParams,
  portalLink,
  readAmount,
  readHello,
  type PortalDeps,
} from '../../../lib/cassis/portal'
import { parseCopUri } from '../../../lib/cassis/cop/uri'
import type { Invoice } from '../../../lib/cassis/wasm'

const ID = 'ab'.repeat(32)

/** A payer on the other end of a portal flow. */
const payer = (...lines: (string | undefined)[]) => {
  const sent: string[] = []
  const queue = [...lines]
  let wake: (() => void) | undefined
  const stream = {
    send: async (line: string) => {
      sent.push(line.trim())
    },
    next: async () => {
      while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve))
      return queue.shift()
    },
    close: vi.fn(),
    finish: vi.fn(async () => {}),
  }
  return {
    stream,
    sent,
    say: (line: string | undefined) => {
      queue.push(line)
      wake?.()
    },
    tags: () => sent.map((line) => line.split(' ')[0]),
    bodies: (tag: string) =>
      sent.filter((line) => line.startsWith(`${tag} `)).map((line) => JSON.parse(line.slice(tag.length + 1))),
  }
}

const hello = (body: Record<string, unknown>) => `hello ${JSON.stringify(body)}`
const action = (amount: unknown) => `action ${JSON.stringify({ name: 'continue', signals: { pay: { amount } } })}`
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const deps = (overrides: Partial<PortalDeps> = {}): PortalDeps & { issued: { amountSat: number }[] } => {
  const issued: { amountSat: number }[] = []
  return {
    issued,
    issueInvoice: vi.fn(async (params) => {
      issued.push(params)
      return {
        payment_hash: `hash${issued.length}`,
        amount_msat: params.amountSat * 1000,
        expires_at: 4_000_000_000,
      } as Invoice
    }),
    waitPaid: () => new Promise(() => {}),
    ...overrides,
  }
}

describe('payment portal links', () => {
  it('carry the amount, and nothing else', () => {
    expect(linkParams(21)).toEqual({ amount: '21' })
    expect(linkParams()).toEqual({})
    expect(linkParams(0)).toEqual({})
    expect(parseCopUri(portalLink(ID, 'https://relay.example/', 21))).toEqual({
      endpoint: ID,
      relay: 'https://relay.example/',
      params: { amount: '21' },
    })
    expect(parseCopUri(portalLink(ID, undefined))).toEqual({ endpoint: ID, params: {} })
  })

  it('read the amount back, refusing one that makes no sense', () => {
    expect(readAmount({ amount: '21', currency: 'USD' })).toBe(21)
    expect(readAmount({})).toBeUndefined()
    expect(() => readAmount({ amount: '0' })).toThrow(/no valid amount/)
    expect(() => readAmount({ amount: '1.5' })).toThrow(/no valid amount/)
  })

  it('read hellos and typed amounts', () => {
    expect(readHello({ params: { amount: '21', n: 3 }, session: 'abc', force_resume: true })).toEqual({
      params: { amount: '21' },
      session: 'abc',
      forceResume: true,
    })
    expect(amountOf(21)).toBe(21)
    expect(amountOf(' 1000 ')).toBe(1000)
    expect(amountOf(0)).toBeUndefined()
    expect(amountOf('lots')).toBeUndefined()
  })
})

describe('payment portal flows', () => {
  it('sends the invoice of a set amount straight away, and marks the link single use', async () => {
    const d = deps()
    const flow = payer(hello({ params: { amount: '21' }, session: 's1' }), undefined)
    await new Portal(d).serve(flow.stream)
    expect(flow.tags()).toEqual(['metadata', 'invoice'])
    expect(flow.bodies('metadata')[0]).toEqual({ mode: 'single_use' })
    expect(flow.bodies('invoice')[0].invoice).toMatchObject({ payment_hash: 'hash1', amount_msat: 21_000 })
  })

  it('gives a payer back in the same flow the same invoice, and another payer a new one', async () => {
    const d = deps()
    const portal = new Portal(d)
    const hashes: string[] = []
    for (const session of ['s1', 's1', 's2']) {
      const flow = payer(hello({ params: { amount: '21' }, session }), undefined)
      await portal.serve(flow.stream)
      hashes.push(flow.bodies('invoice')[0].invoice.payment_hash)
    }
    expect(hashes).toEqual(['hash1', 'hash1', 'hash2'])
  })

  it('asks the payer how much, then sends the invoice for it', async () => {
    const d = deps()
    const flow = payer(hello({ session: 's1' }))
    const serving = new Portal(d).serve(flow.stream)
    await tick()
    expect(flow.tags().slice(0, 2)).toEqual(['metadata', 'signal'])
    expect(flow.bodies('metadata')[0]).toEqual({ mode: 'single_use' })
    expect(flow.bodies('element').map((element) => element.id)).toEqual(['page', 'amount', 'continue', 'status'])

    flow.say(action('lots'))
    await tick()
    expect(flow.bodies('element').at(-1)).toMatchObject({ id: 'status', variant: 'failure' })

    flow.say(action('1000'))
    await tick()
    await tick()
    expect(d.issued.at(-1)).toEqual({ amountSat: 1000, expiresInSecs: 900 })
    expect(flow.bodies('invoice')[0].invoice.amount_msat).toBe(1_000_000)
    expect(flow.bodies('element').at(-1)).toMatchObject({ id: 'status', variant: 'info' })
    flow.say(undefined)
    await serving
  })

  it('tells the payer when the invoice is paid', async () => {
    let paid!: (value: boolean) => void
    const d = deps({ waitPaid: () => new Promise((resolve) => (paid = resolve)) })
    const flow = payer(hello({ session: 's1' }))
    const serving = new Portal(d).serve(flow.stream)
    await tick()
    flow.say(action(500))
    await tick()
    await tick()
    paid(true)
    await tick()
    await tick()
    expect(flow.bodies('element').at(-1)).toMatchObject({
      id: 'status',
      variant: 'success',
      text: 'Paid 500 sats, thank you!',
    })
    flow.say(undefined)
    await serving
  })

  it('closes a flow it cannot resume, or that has no session', async () => {
    const portal = new Portal(deps())
    const unknown = payer(hello({ session: 'gone', force_resume: true }))
    await portal.serve(unknown.stream)
    expect(unknown.bodies('close')).toEqual([{ reason: 'session_not_found' }])
    expect(unknown.stream.finish).toHaveBeenCalled()

    const anonymous = payer(hello({}))
    await portal.serve(anonymous.stream)
    expect(anonymous.bodies('close')).toEqual([{ reason: 'session_required' }])
  })

  it('shows why a link cannot be paid', async () => {
    const flow = payer(hello({ params: { amount: '0' }, session: 's1' }), undefined)
    await new Portal(deps()).serve(flow.stream)
    expect(flow.bodies('metadata')[0]).toEqual({ mode: 'single_use' })
    expect(flow.bodies('element').at(-1)).toMatchObject({ id: 'status', variant: 'failure' })
  })
})
