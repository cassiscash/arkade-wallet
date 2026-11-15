import { describe, expect, it, vi } from 'vitest'
import { parseCopUri } from '../../../lib/cassis/cop/uri'
import { evaluate, evaluateDeep, evaluateText, getAt, setAt, type EvalContext } from '../../../lib/cassis/cop/data'
import { CopSession, type MessageStream } from '../../../lib/cassis/cop/session'
import { isoDurationSecs, offerExpirySecs, offerMsat } from '../../../lib/cassis/cop/offer'
import { Currencies } from '../../../lib/types'
import { isOperatorNetwork, networkIdForOperator, operatorUrlOf } from '../../../lib/cassis/network'

const ENDPOINT = '5f1c9d0a27e4b6c38d2f71a09e4b5c6d8a3f2e1b0c9d8e7f6a5b4c3d2e1f0a9b'

describe('cop: URIs', () => {
  it('parses the spec examples', () => {
    expect(parseCopUri(`cop:${ENDPOINT}`)).toEqual({ endpoint: ENDPOINT })
    expect(parseCopUri(`cop:${ENDPOINT}?claim=table-12&name=Luigi%27s%20Pizza&unknown=1`)).toEqual({
      endpoint: ENDPOINT,
      claim: 'table-12',
      name: "Luigi's Pizza",
    })
    expect(parseCopUri(`COP:${ENDPOINT.toUpperCase()}?relay=https%3A%2F%2Frelay.example.com`)).toEqual({
      endpoint: ENDPOINT,
      relay: 'https://relay.example.com',
    })
  })

  it('refuses bad endpoints and Tor-only relays', () => {
    expect(() => parseCopUri('cop:abcd')).toThrow(/endpoint/)
    expect(() => parseCopUri(`cop:${ENDPOINT}?relay=not%20a%20url`)).toThrow(/relay/)
    expect(() =>
      parseCopUri(
        `cop:${ENDPOINT}?relay=http%3A%2F%2Fexampleonionrelayaddressxxxxxxxxxxxxxxxxxxxxxxxxxxx.onion&claim=till-3`,
      ),
    ).toThrow(/Tor/)
  })
})

describe('cassis network ids', () => {
  it('maps operators to ids and back', () => {
    expect(networkIdForOperator('https://arkade.computer')).toBe('arkade')
    expect(networkIdForOperator('https://mutinynet.arkade.sh/')).toBe('arkade::mutinynet')
    expect(networkIdForOperator('http://localhost:7070')).toBe('arkade::localhost:7070')
    expect(operatorUrlOf('arkade::127.0.0.1:7070')).toBe('http://127.0.0.1:7070')
    expect(operatorUrlOf('arkade::operator.example.com')).toBe('https://operator.example.com')
    expect(operatorUrlOf('cashu::mint.example.com')).toBeUndefined()
  })

  it('recognises the wallet operator under any of its names', () => {
    expect(isOperatorNetwork('arkade', 'https://arkade.computer')).toBe(true)
    expect(isOperatorNetwork('arkade::arkade.computer', 'https://arkade.computer')).toBe(true)
    expect(isOperatorNetwork('arkade::mutinynet', 'https://arkade.computer')).toBe(false)
    expect(isOperatorNetwork('arkade::localhost:7070', 'http://localhost:7070')).toBe(true)
    expect(isOperatorNetwork('liquid', 'https://arkade.computer')).toBe(false)
  })
})

describe('cop data binding', () => {
  const model = { order: { address: '221B', items: [{ name: 'olives' }, { name: 'chili' }] }, total: 10.75, 'a/b': 1 }
  const ctx: EvalContext = { model, scope: { base: '' }, locale: 'en' }

  it('reads and writes JSON pointers without mutating', () => {
    expect(getAt(model, '/order/items/1/name')).toBe('chili')
    expect(getAt(model, '/a~1b')).toBe(1)
    const next = setAt(model, '/order/address', 'Baker St')
    expect(getAt(next, '/order/address')).toBe('Baker St')
    expect(model.order.address).toBe('221B')
    expect(getAt(setAt(model, '/order/address', null), '/order')).toEqual({ items: model.order.items })
    expect(setAt(model, '/', { fresh: true })).toEqual({ fresh: true })
    expect(getAt(setAt({}, '/deep/new/key', 3), '/deep/new/key')).toBe(3)
  })

  it('resolves relative paths in template scopes', () => {
    const item: EvalContext = { ...ctx, scope: { base: '/order/items/1', index: 1 } }
    expect(evaluate({ path: 'name' }, item)).toBe('chili')
    expect(evaluate({ path: '/total' }, item)).toBe(10.75)
    expect(evaluateText({ call: 'formatString', args: { value: '#${@index(offset: 1)} ${name}' } }, item)).toBe(
      '#2 chili',
    )
  })

  it('formats strings with paths and nested calls', () => {
    const value =
      "Thanks! Your total is ${formatCurrency(value:${/total}, currency:'USD')} to ${/order/address}. \\${not}"
    expect(evaluateText({ call: 'formatString', args: { value } }, ctx)).toBe(
      'Thanks! Your total is $10.75 to 221B. ${not}',
    )
  })

  it('runs the checks of the Basic Catalog', () => {
    expect(evaluate({ call: 'required', args: { value: { path: '/order/address' } } }, ctx)).toBe(true)
    expect(evaluate({ call: 'required', args: { value: { path: '/missing' } } }, ctx)).toBe(false)
    expect(evaluate({ call: 'email', args: { value: 'jane@example.com' } }, ctx)).toBe(true)
    expect(evaluate({ call: 'numeric', args: { value: { path: '/total' }, min: 11 } }, ctx)).toBe(false)
    expect(evaluate({ call: 'length', args: { value: 'abc', max: 2 } }, ctx)).toBe(false)
    expect(evaluate({ call: 'and', args: { values: [true, { call: 'not', args: { value: false } }] } }, ctx)).toBe(true)
    expect(evaluate({ call: 'pluralize', args: { value: 1, one: 'pizza', other: 'pizzas' } }, ctx)).toBe('pizza')
  })

  it('resolves action contexts deeply', () => {
    expect(evaluateDeep({ address: { path: '/order/address' }, topping: null, nested: { n: 1 } }, ctx)).toEqual({
      address: '221B',
      topping: null,
      nested: { n: 1 },
    })
  })
})

const stream = (lines: string[] = []) => {
  const sent: string[] = []
  const s: MessageStream = {
    send: vi.fn(async (line: string) => {
      sent.push(line)
    }),
    next: vi.fn(async () => lines.shift()),
    close: vi.fn(),
  }
  return { stream: s, sent }
}

const message = (body: object) => JSON.stringify({ version: 'v1.0', ...body })

describe('cop sessions', () => {
  it('applies surfaces, data and invoices in order', async () => {
    const { stream: s } = stream([
      message({
        createSurface: {
          surfaceId: 'menu',
          components: [{ id: 'root', component: 'Text', text: { path: '/name' } }],
          dataModel: { name: 'Jane' },
        },
      }),
      message({ updateComponents: { surfaceId: 'menu', components: [{ id: 'extra', component: 'Divider' }] } }),
      message({ updateDataModel: { surfaceId: 'menu', path: '/name', value: 'Jane Smith' } }),
      message({ invoice: { invoice: '{"x":1}', memo: 'Pepperoni' } }),
      message({ invoiceRequest: { amount: '24.00', currency: 'USD', memo: 'Refund' } }),
    ])
    const session = new CopSession(s)
    await session.run()
    const state = session.getState()
    expect(state.status).toBe('closed')
    expect(state.surfaces).toHaveLength(1)
    expect(Object.keys(state.surfaces[0].components)).toEqual(['root', 'extra'])
    expect(state.surfaces[0].model).toEqual({ name: 'Jane Smith' })
    expect(state.invoice).toEqual({ invoice: '{"x":1}', memo: 'Pepperoni' })
    expect(state.invoiceSeq).toBe(1)
    expect(state.invoiceRequest).toMatchObject({ amount: '24.00', currency: 'USD' })
  })

  it('closes on an unsupported version', async () => {
    const { stream: s } = stream([JSON.stringify({ version: 'v9', deleteSurface: { surfaceId: 'x' } })])
    const session = new CopSession(s)
    await session.run()
    expect(session.getState().status).toBe('failed')
    expect(s.close).toHaveBeenCalled()
  })

  it('sends actions with resolved contexts, and the data model when asked', async () => {
    const { stream: s, sent } = stream()
    const session = new CopSession(s)
    session.apply(
      message({
        createSurface: {
          surfaceId: 'form',
          sendDataModel: true,
          components: [{ id: 'root', component: 'TextField', value: { path: '/email' } }],
        },
      }),
    )
    session.setValue('form', '/email', 'jane@example.com')
    await session.sendAction({
      surfaceId: 'form',
      sourceComponentId: 'submit',
      event: { name: 'submitForm', context: { email: { path: '/email' }, subscribed: true } },
      scope: { base: '' },
    })
    const action = JSON.parse(sent[0])
    expect(action.version).toBe('v1.0')
    expect(action.action).toMatchObject({
      name: 'submitForm',
      surfaceId: 'form',
      sourceComponentId: 'submit',
      context: { email: 'jane@example.com', subscribed: true },
      dataModel: { email: 'jane@example.com' },
    })
    expect(action.action.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)

    await session.sendInvoice('{"payment_hash":"00"}')
    expect(JSON.parse(sent[1])).toEqual({ version: 'v1.0', invoice: { invoice: '{"payment_hash":"00"}' } })
  })
})

describe('invoice requests', () => {
  const fromFiat = (amount: number, currency: Currencies) => (currency === Currencies.USD ? amount * 1000 : NaN)

  it('prices offers in msat', () => {
    expect(offerMsat('1000', 'SAT', fromFiat)).toBe(1_000_000)
    expect(offerMsat('0.0001', 'BTC', fromFiat)).toBe(10_000_000)
    expect(offerMsat('24.00', 'USD', fromFiat)).toBe(24_000_000)
    expect(offerMsat('24', 'XYZ', fromFiat)).toBeUndefined()
    expect(offerMsat('-1', 'SAT', fromFiat)).toBeUndefined()
    expect(offerMsat('1e3', 'SAT', fromFiat)).toBeUndefined()
  })

  it('reads ISO 8601 durations', () => {
    expect(isoDurationSecs('PT15M')).toBe(900)
    expect(isoDurationSecs('P1DT2H')).toBe(93_600)
    expect(isoDurationSecs('PT')).toBeUndefined()
    expect(offerExpirySecs('PT1S')).toBe(60)
    expect(offerExpirySecs('P30D')).toBe(86_400)
    expect(offerExpirySecs(undefined)).toBe(900)
  })
})
