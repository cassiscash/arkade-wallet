// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { Currencies } from '../../../lib/types'
import { Portal, amountOf, linkParams, noteOf, portalLink, readAsk, readHello, type PortalDeps } from '../../../lib/cassis/portal'
import { parseCopUri } from '../../../lib/cassis/cop/uri'
import type { Invoice } from '../../../lib/cassis/wasm'

const ID = 'ab'.repeat(32)

/** A payer on the other end of a portal flow. */
const payer = (...lines: string[]) => {
  const sent: string[] = []
  const queue = [...lines]
  let wake: (() => void) | undefined
  const stream = {
    send: async (line: string) => {
      sent.push(line.trim())
    },
    next: async () => {
      while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve))
      return queue.shift() as string | undefined
    },
    close: vi.fn(),
    finish: vi.fn(async () => {}),
  }
  return {
    stream,
    sent,
    say: (line: string | undefined) => {
      queue.push(line as string)
      wake?.()
    },
    tags: () => sent.map((line) => line.split(' ')[0]),
    bodies: (tag: string) => sent.filter((line) => line.startsWith(`${tag} `)).map((line) => JSON.parse(line.slice(tag.length + 1))),
  }
}

const hello = (body: Record<string, unknown>) => `hello ${JSON.stringify(body)}`
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const deps = (overrides: Partial<PortalDeps> = {}): PortalDeps & { issued: unknown[] } => {
  const issued: unknown[] = []
  return {
    issued,
    issueInvoice: vi.fn(async (params) => {
      issued.push(params)
      return { payment_hash: `hash${issued.length}`, amount_msat: params.amountSat * 1000, expires_at: 4_000_000_000 } as Invoice
    }),
    satsPerUnit: () => 2_000,
    waitPaid: () => new Promise(() => {}),
    ...overrides,
  }
}

describe('payment portal links', () => {
  it('carry their terms, and read them back', () => {
    const fiat = linkParams({ amount: { fiat: 12.5, currency: Currencies.USD }, description: 'Two coffees' })
    expect(fiat).toEqual({ amount: '12.50', currency: 'USD', description: 'Two coffees' })
    expect(readAsk(fiat)).toMatchObject({ amount: { fiat: 12.5, currency: Currencies.USD }, description: 'Two coffees' })
    expect(linkParams({ amount: { fiat: 1500, currency: Currencies.JPY } }).amount).toBe('1500')
    expect(linkParams({ currency: Currencies.EUR, note: true, reuse: true })).toEqual({ currency: 'EUR', note: '1', reuse: '1' })
    expect(linkParams({})).toEqual({})

    const link = portalLink(ID, 'https://relay.example/', { amount: { sats: 21 }, description: 'café=1&2' })
    expect(parseCopUri(link)).toEqual({
      endpoint: ID,
      relay: 'https://relay.example/',
      params: { amount: '21', description: 'café=1&2' },
    })
  })

  it('refuse amounts and currencies that make no sense', () => {
    expect(() => readAsk({ amount: '0' })).toThrow(/no valid amount/)
    expect(() => readAsk({ amount: '1.5' })).toThrow(/no valid amount/)
    expect(() => readAsk({ amount: '-1', currency: 'USD' })).toThrow(/no valid amount/)
    expect(() => readAsk({ amount: '1', currency: 'XYZ' })).toThrow(/currency/)
    expect(readAsk({ reuse: 'true' }).reuse).toBe(false)
    expect(readAsk({ reuse: '1' }).reuse).toBe(true)
  })

  it('read hellos, typed amounts and notes', () => {
    expect(readHello({ params: { amount: '21', n: 3 }, session: 'abc', force_resume: true })).toEqual({
      params: { amount: '21' },
      session: 'abc',
      forceResume: true,
    })
    expect(amountOf(21)).toBe(21)
    expect(amountOf(' 1000 ')).toBe(1000)
    expect(amountOf(0)).toBeUndefined()
    expect(amountOf('lots')).toBeUndefined()
    expect(noteOf('  hi  ')).toBe('hi')
    expect(noteOf(' ')).toBeUndefined()
    expect(noteOf('é'.repeat(300))).toHaveLength(280)
  })
})

describe('payment portal flows', () => {
  it('sends the invoice of a set amount straight away, and marks the link single use', async () => {
    const portal = new Portal(deps())
    const flow = payer(hello({ params: { amount: '21', description: 'Tip' }, session: 's1' }), undefined as never)
    await portal.serve(flow.stream)
    expect(flow.tags()).toEqual(['metadata', 'invoice'])
    expect(flow.bodies('metadata')[0]).toEqual({ description: 'Tip', mode: 'single_use' })
    expect(flow.bodies('invoice')[0].invoice).toMatchObject({ payment_hash: 'hash1', amount_msat: 21_000 })
  })

  it('gives a payer back in the same flow the same invoice', async () => {
    const d = deps()
    const portal = new Portal(d)
    for (const _ of [1, 2]) {
      const flow = payer(hello({ params: { amount: '21', reuse: '1' }, session: 's1' }), undefined as never)
      await portal.serve(flow.stream)
      expect(flow.bodies('invoice')[0].invoice.payment_hash).toBe('hash1')
      expect(flow.bodies('metadata')[0].mode).toBeUndefined()
    }
    expect(d.issued).toHaveLength(1)
  })

  it('prices a fiat link at the rate of the moment', async () => {
    const d = deps()
    const flow = payer(hello({ params: { amount: '1.25', currency: 'EUR' }, session: 's1' }), undefined as never)
    await new Portal(d).serve(flow.stream)
    expect(d.issued[0]).toMatchObject({ amountSat: 2_500 })
  })

  it('asks how much, then sends the invoice for it with the payer note', async () => {
    const d = deps()
    const flow = payer(hello({ params: { note: '1' }, session: 's1' }))
    const serving = new Portal(d).serve(flow.stream)
    await tick()
    expect(flow.tags().slice(0, 2)).toEqual(['metadata', 'signal'])
    const ids = flow.bodies('element').map((element) => element.id)
    expect(ids).toEqual(expect.arrayContaining(['page', 'title', 'amount', 'note', 'continue', 'status']))

    flow.say(`action ${JSON.stringify({ name: 'continue', signals: { pay: { amount: 'lots', note: '' } } })}`)
    await tick()
    expect(flow.bodies('element').at(-1)).toMatchObject({ id: 'status', variant: 'failure' })

    flow.say(`action ${JSON.stringify({ name: 'continue', signals: { pay: { amount: '1000', note: ' see you ' } } })}`)
    await tick()
    await tick()
    expect(d.issued.at(-1)).toMatchObject({ amountSat: 1000, note: 'see you' })
    expect(flow.bodies('invoice')[0].invoice.amount_msat).toBe(1_000_000)
    expect(flow.bodies('element').at(-1)).toMatchObject({ id: 'status', variant: 'info' })
    flow.say(undefined)
    await serving
  })

  it('tells the payer when the invoice is paid', async () => {
    let paid!: (value: boolean) => void
    const d = deps({ waitPaid: () => new Promise((resolve) => (paid = resolve)) })
    const flow = payer(hello({ params: {}, session: 's1' }))
    const serving = new Portal(d).serve(flow.stream)
    await tick()
    flow.say(`action ${JSON.stringify({ name: 'continue', signals: { pay: { amount: 500 } } })}`)
    await tick()
    await tick()
    paid(true)
    await tick()
    await tick()
    expect(flow.bodies('element').at(-1)).toMatchObject({ id: 'status', variant: 'success', text: 'Paid 500 sats, thank you!' })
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
    const flow = payer(hello({ params: { amount: '0' }, session: 's1' }), undefined as never)
    await new Portal(deps()).serve(flow.stream)
    expect(flow.bodies('metadata')[0]).toEqual({ mode: 'single_use' })
    expect(flow.bodies('element').at(-1)).toMatchObject({ id: 'status', variant: 'failure' })
  })
})
