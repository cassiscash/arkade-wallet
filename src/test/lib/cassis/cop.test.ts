// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { CopUriError, formatCopUri, isCopUri, newSessionId, parseCopUri } from '../../../lib/cassis/cop/uri'
import { findOrderLink, looksLikeWebAddress, resolveOrder } from '../../../lib/cassis/cop/web'
import {
  CopSession,
  SESSION_NOT_FOUND,
  helloFor,
  type CopEvent,
  type LineStream,
} from '../../../lib/cassis/cop/session'
import { isCassisInput, isCassisInvoice } from '../../../lib/cassis/input'

const ID = '5f1c9d0a27e4b6c38d2f71a09e4b5c6d8a3f2e1b0c9d8e7f6a5b4c3d2e1f0a9b'

/** A stream the test plays the server on. */
const fakeStream = () => {
  const sent: string[] = []
  const queue: (string | undefined)[] = []
  let wake: (() => void) | undefined
  const stream: LineStream = {
    send: async (line) => {
      sent.push(line)
    },
    next: async () => {
      while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve))
      return queue.shift()
    },
    close: vi.fn(),
  }
  const push = (line: string | undefined) => {
    queue.push(line)
    wake?.()
  }
  return { stream, sent, push }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('cop:// URIs', () => {
  it('parses and prints them as freya-cop does', () => {
    const uri = parseCopUri(
      `COP://${ID.toUpperCase()}?_relay=http%3A%2F%2Fr.example&other=1#table=12&name=Luigi%27s%20Pizza&session=x`,
    )
    expect(uri.endpoint).toBe(ID)
    expect(uri.relay).toBe('http://r.example')
    expect(uri.params).toEqual({ table: '12', name: "Luigi's Pizza", session: 'x' })
    expect(parseCopUri(formatCopUri(uri))).toEqual(uri)
    expect(isCopUri(`cop://${ID}`)).toBe(true)
    expect(isCopUri(`cop:${ID}`)).toBe(false)
  })

  it('rejects invalid ones', () => {
    for (const bad of [
      'cop://abc',
      `cop://${ID}#a`,
      `cop://${ID}#a=1&a=2`,
      `cop://${ID}#=1`,
      `http://${ID}`,
      `cop://${ID}#a=%ZZ`,
      `cop://${ID}?_relay=http%3A%2F%2Fexample.onion`,
    ]) {
      expect(() => parseCopUri(bad), bad).toThrow(CopUriError)
    }
  })

  it('makes sessions of 128 random bits', () => {
    const [a, b] = [newSessionId(), newSessionId()]
    expect(a).toHaveLength(22)
    expect(a).not.toBe(b)
  })
})

describe('web addresses', () => {
  it('finds the order link in the head only', () => {
    const page = `<html><head><title>x</title>
      <link rel="stylesheet" href="a.css">
      <LINK href='cop://${ID}#table=1' REL="alternate cassis-order"/>
      </head><body><link rel="cassis-order" href="cop://${'0'.repeat(64)}"></body></html>`
    expect(findOrderLink(page)).toBe(`cop://${ID}#table=1`)
    expect(findOrderLink(`<head></head><body><link rel="cassis-order" href="cop://${ID}">`)).toBeUndefined()
    expect(findOrderLink('<head><link rel="cassis-order" href="https://x"></head>')).toBeUndefined()
  })

  it('tells web addresses from other things payers paste', () => {
    expect(looksLikeWebAddress('example.com/order/1')).toBe(true)
    expect(looksLikeWebAddress('https://shop.example.com')).toBe(true)
    expect(looksLikeWebAddress('user@example.com')).toBe(false)
    expect(looksLikeWebAddress('bc1qxyz')).toBe(false)
  })

  it('resolves a web address over HTTPS only', async () => {
    const fetcher = vi.fn(async (url: string) => ({
      url,
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/html' }),
      text: async () => `<head><link rel="cassis-order" href="cop://${ID}#table=3"></head>`,
    }))
    const uri = await resolveOrder('http://shop.example.com/t/3', fetcher as never)
    expect(fetcher).toHaveBeenCalledWith('https://shop.example.com/t/3', expect.anything())
    expect(uri).toEqual({ endpoint: ID, params: { table: '3' } })
    await expect(resolveOrder('ftp://x.example')).rejects.toThrow(/not an order address/)
  })
})

describe('cassis inputs', () => {
  it('recognizes cop:// URIs and bare invoices', () => {
    expect(isCassisInput(`cop://${ID}`)).toBe(true)
    expect(isCassisInvoice('{"payment_hash":"ab","networks":[]}')).toBe(true)
    expect(isCassisInvoice('{"foo":1}')).toBe(false)
    expect(isCassisInput('lnbc1')).toBe(false)
  })
})

describe('order sessions', () => {
  const uri = parseCopUri(`cop://${ID}#table=12&name=Luigi%27s%20Pizza`)

  it('says hello with the params, the session, and force_resume when reopening', () => {
    expect(helloFor(uri, 'abc', false)).toEqual({ params: { table: '12', name: "Luigi's Pizza" }, session: 'abc' })
    expect(helloFor(uri, 'abc', true)).toMatchObject({ force_resume: true })
    expect(helloFor(parseCopUri(`cop://${ID}`), 'abc', false)).toEqual({ session: 'abc' })
  })

  it('draws the page, hands over invoices and invoice requests, and answers with an invoice', async () => {
    const { stream, sent, push } = fakeStream()
    const session = new CopSession(stream, uri, 'abc', false)
    const events: CopEvent[] = []
    session.onEvent((event) => events.push(event))
    void session.run()
    expect(sent[0].trim()).toBe(`hello ${JSON.stringify(helloFor(uri, 'abc', false))}`)

    push('metadata {"name":"Luigi","mode":"single_use"}')
    push('element {"id":"title","type":"text","variant":"h1","text":"Choose your pizza"}')
    push('element {"id":"pay","type":"button","label":"Pay","onPress":{"action":"pay"}}')
    push('invoice {"invoice":{"payment_hash":"ab"}}')
    push('invoicerequest {"amount":24000,"description":"Refund"}')
    push('invoicerequest {"description":"no amount"}')
    push('this is not a message')
    await tick()
    await tick()

    expect(session.name).toBe('Luigi')
    expect(session.singleUse).toBe(true)
    expect(session.getState().hasMetadata).toBe(true)
    expect(session.tree().map((node) => node.attrs.text ?? node.attrs.label)).toEqual(['Choose your pizza', 'Pay'])
    expect(events).toEqual([
      { kind: 'invoice', invoice: { payment_hash: 'ab' } },
      { kind: 'invoicerequest', request: { amountSat: 24000, description: 'Refund' } },
    ])

    expect(session.trigger('pay', 'onPress')).toBe(true)
    await session.sendInvoice({ payment_hash: 'cd' })
    expect(sent.slice(1).map((line) => line.trim().split(' ')[0])).toEqual(['action', 'invoice'])
    expect(JSON.parse(sent[2].slice('invoice '.length))).toEqual({ invoice: { payment_hash: 'cd' } })
  })

  it("ends with the server's close reason", async () => {
    const { stream, push } = fakeStream()
    const session = new CopSession(stream, uri, 'abc', true)
    const done = session.run()
    push(`close {"reason":"${SESSION_NOT_FOUND}"}`)
    await done
    expect(session.getState()).toMatchObject({ status: 'closed', closeReason: SESSION_NOT_FOUND })
    expect(stream.close).toHaveBeenCalled()
  })

  it('ends when the server finishes the stream', async () => {
    const { stream, push } = fakeStream()
    const session = new CopSession(stream, uri, 'abc', false)
    const done = session.run()
    push(undefined)
    await done
    expect(session.getState().status).toBe('closed')
    expect(session.getState().closeReason).toBeUndefined()
  })
})
