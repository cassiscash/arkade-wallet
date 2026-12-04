/**
 * The wallet's own payment portal: a Cassis Order Protocol server on its own
 * iroh endpoint, served while the app is open, that payers reach through the
 * `cop://` link the receive screen shows. A pared-down port of caskade's portal.
 *
 * The link's one parameter is `amount`, in sats, when the receive screen has
 * one: the payer gets the invoice for it as soon as it connects, with no page
 * at all. Without it the page asks the payer how much, then sends the invoice
 * for that. Other parameters are ignored. A payer can change the amount of a
 * link, but all that gets them is an invoice for what they asked for: what was
 * received is what the invoices say.
 *
 * Every flow is marked `single_use`, so a payer's wallet that scans the link
 * again goes back to the flow it started; the portal still serves any number
 * of payers, each in a flow of its own. Flows (the `session` of each `hello`)
 * are remembered while the app runs, so a payer who reconnects gets the same
 * invoice and page back. One who asks to resume (`force_resume`) a flow the
 * portal does not know is told `session_not_found`.
 */
import { Handler, Outbox, encodeLine, parseRendererMessage, ui, type Json, type JsonObject } from 'hypereffect'
import { SESSION_NOT_FOUND, type LineStream } from './cop/session'
import { formatCopUri } from './cop/uri'
import type { Invoice } from './wasm'

/** How many flows are remembered: the oldest is forgotten first. */
const MAX_SESSIONS = 512
const INVOICE_TTL_SECS = 15 * 60

/** The link's fragment parameters, as the `hello` brings them back. */
export const linkParams = (amountSat?: number): Record<string, string> =>
  amountSat && amountSat > 0 ? { amount: String(amountSat) } : {}

export const portalLink = (endpoint: string, relay: string | undefined, amountSat?: number): string =>
  formatCopUri({ endpoint, relay, params: linkParams(amountSat) })

/** The amount a link asks for, `undefined` when the payer chooses. Throws for one that makes no sense. */
export const readAmount = (params: Record<string, string>): number | undefined => {
  if (params.amount === undefined) return undefined
  const sats = /^\d+$/.test(params.amount) ? Number(params.amount) : NaN
  if (!Number.isSafeInteger(sats) || sats <= 0) throw new Error('this link asks for no valid amount')
  return sats
}

interface Hello {
  params: Record<string, string>
  session: string
  forceResume: boolean
}

export const readHello = (body: JsonObject): Hello => {
  const params: Record<string, string> = {}
  if (typeof body.params === 'object' && body.params !== null && !Array.isArray(body.params)) {
    for (const [key, value] of Object.entries(body.params)) if (typeof value === 'string') params[key] = value
  }
  return {
    params,
    session: typeof body.session === 'string' ? body.session : '',
    forceResume: body.force_resume === true,
  }
}

/** An amount as the payer typed it: a number input may send a number or a string. */
export const amountOf = (value: Json | undefined): number | undefined => {
  const sats =
    typeof value === 'number' ? value : typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(sats) && sats > 0 ? sats : undefined
}

type Status =
  | { kind: 'none' }
  | { kind: 'error'; error: string }
  | { kind: 'sent'; sats: number }
  | { kind: 'paid'; sats: number }

interface RememberedSession {
  invoice?: Invoice
  status: Status
  at: number
}

export interface PortalDeps {
  /** Issue an invoice for this wallet. */
  issueInvoice(params: { amountSat: number; expiresInSecs: number }): Promise<Invoice>
  /** Resolves once the invoice with this payment hash is paid, or with `false` once it can no longer be. */
  waitPaid(paymentHash: string, until: number): Promise<boolean>
  now?: () => number
}

const unixNow = () => Math.floor(Date.now() / 1000)

/** One payment portal: its remembered flows outlive each connection. */
export class Portal {
  private sessions = new Map<string, RememberedSession>()

  constructor(private readonly deps: PortalDeps) {}

  private now() {
    return (this.deps.now ?? unixNow)()
  }

  private keep(id: string, edit: (session: RememberedSession) => void) {
    let session = this.sessions.get(id)
    if (!session) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = [...this.sessions.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (oldest) this.sessions.delete(oldest[0])
      }
      session = { status: { kind: 'none' }, at: this.now() }
      this.sessions.set(id, session)
    }
    session.at = this.now()
    edit(session)
  }

  /** An invoice that can still be paid. */
  private payable(invoice: Invoice | undefined): Invoice | undefined {
    return invoice && invoice.expires_at > this.now() + 30 ? invoice : undefined
  }

  /** Serve one flow a payer opened, until it leaves. */
  async serve(stream: LineStream & { finish?(): Promise<void> }): Promise<void> {
    const send = async (out: Outbox) => {
      for (const line of out.take().split('\n')) if (line) await stream.send(line)
    }
    const first = await stream.next()
    if (first === undefined) return
    let hello: Hello
    try {
      const message = parseRendererMessage(first)
      if (message.tag !== 'hello') throw new Error('the flow does not start with a hello')
      hello = readHello(message.body)
    } catch {
      return stream.close()
    }
    const out = new Outbox()
    if (!hello.session) {
      out.close({ reason: 'session_required' })
      await send(out)
      return this.finish(stream)
    }
    const session = hello.session
    const earlier = this.sessions.get(session)
    if (hello.forceResume && !earlier) {
      out.close({ reason: SESSION_NOT_FOUND })
      await send(out)
      return this.finish(stream)
    }
    this.keep(session, () => {})
    out.metadata({ mode: 'single_use' })

    let amount: number | undefined
    try {
      amount = readAmount(hello.params)
    } catch (err) {
      this.fail(out, err instanceof Error ? err.message : String(err))
      await send(out)
      return this.drain(stream)
    }

    const sendInvoice = async (invoice: Invoice) => {
      this.keep(session, (s) => (s.invoice = invoice))
      await stream.send(encodeLine('invoice', { invoice }))
    }
    const earlierInvoice = this.payable(earlier?.invoice)

    if (amount) {
      // The invoice straight away, and no page. A payer back in the same flow
      // gets the same invoice, while it can be paid.
      let invoice = earlierInvoice
      if (!invoice) {
        try {
          invoice = await this.deps.issueInvoice({ amountSat: amount, expiresInSecs: INVOICE_TTL_SECS })
        } catch (err) {
          this.fail(out, err instanceof Error ? err.message : String(err))
          await send(out)
          return this.drain(stream)
        }
      }
      await send(out)
      await sendInvoice(invoice)
      return this.drain(stream)
    }

    // No amount: ask how much, then send the invoice for it.
    out.signal({ pay: { amount: '' } })
    const status = earlier?.status ?? { kind: 'none' }
    this.page(out, status)
    await send(out)
    let watching = 0
    const watch = (invoice: Invoice, sats: number) => {
      const id = ++watching
      void this.deps.waitPaid(invoice.payment_hash, invoice.expires_at).then(async (paid) => {
        if (!paid || id !== watching) return
        const update = new Outbox()
        this.status(update, { kind: 'paid', sats })
        this.keep(session, (s) => (s.status = { kind: 'paid', sats }))
        await send(update).catch(() => {})
      })
    }
    if (status.kind === 'sent' && earlierInvoice) {
      await sendInvoice(earlierInvoice)
      watch(earlierInvoice, status.sats)
    }
    for (;;) {
      const line = await stream.next()
      if (line === undefined) return
      let message
      try {
        message = parseRendererMessage(line)
      } catch {
        continue
      }
      if (message.tag !== 'action' || message.action.name !== 'continue') continue
      const update = new Outbox()
      const redraw = async (next: Status) => {
        this.status(update, next)
        this.keep(session, (s) => (s.status = next))
        await send(update)
      }
      const sats = amountOf(message.action.signal('pay.amount'))
      if (sats === undefined) {
        await redraw({ kind: 'error', error: 'Type how many sats to pay.' })
        continue
      }
      let invoice: Invoice
      try {
        invoice = await this.deps.issueInvoice({ amountSat: sats, expiresInSecs: INVOICE_TTL_SECS })
      } catch (err) {
        await redraw({ kind: 'error', error: err instanceof Error ? err.message : String(err) })
        continue
      }
      await sendInvoice(invoice)
      await redraw({ kind: 'sent', sats })
      watch(invoice, sats)
    }
  }

  /** Show the payer why the link cannot be paid. */
  private fail(out: Outbox, error: string) {
    out.element(ui.column('page'))
    out.element(ui.notice('status').parent('page').variant('failure').text(error))
  }

  private status(out: Outbox, status: Status) {
    const notice = ui
      .notice('status')
      .parent('page')
      .visible(status.kind !== 'none')
    if (status.kind === 'error') notice.variant('failure').text(status.error)
    else if (status.kind === 'sent')
      notice.variant('info').text(`Pay the invoice for ${status.sats} sats in your wallet.`)
    else if (status.kind === 'paid') notice.variant('success').text(`Paid ${status.sats} sats, thank you!`)
    out.element(notice.before('continue'))
  }

  /** The page of a flow whose payer chooses the amount. */
  private page(out: Outbox, status: Status) {
    out.element(ui.column('page'))
    out.element(
      ui
        .input('amount')
        .parent('page')
        .variant('number')
        .label('Amount (sats)')
        .placeholder('1000')
        .bind('pay.amount')
        .onSubmit(Handler.action('continue')),
    )
    out.element(
      ui.button('continue').parent('page').variant('primary').label('Continue').onPress(Handler.action('continue')),
    )
    this.status(out, status)
  }

  /** Read what the payer sends until it closes the flow: nothing more is asked of it. */
  private async drain(stream: LineStream) {
    while ((await stream.next()) !== undefined) {
      // Nothing to answer.
    }
  }

  private async finish(stream: LineStream & { finish?(): Promise<void> }) {
    if (stream.finish) await stream.finish()
    else stream.close()
  }
}
