/**
 * The wallet's own payment portal: a Cassis Order Protocol server on its own
 * iroh endpoint, served while the app is open, that payers reach through the
 * `cop://` links the receive screen shows. A port of caskade's portal.
 *
 * A link says all there is to know of what it asks for, in its parameters, so
 * a printed one keeps working:
 *
 * - `amount`: the *simple* flow, where the payer gets the invoice as soon as it
 *   connects, with no page at all. Without it the flow is *custom amount*: the
 *   page asks the payer how much, then sends the invoice for that;
 * - `currency` (optional): the fiat currency `amount` is in, turned into sats
 *   at the rate of the moment the invoice is made. Without it `amount` is in
 *   sats. Without `amount`, the payer types how much in that currency;
 * - `description` (optional): the invoice's description;
 * - `note=1` (optional): the page lets the payer leave a note, which comes back
 *   with the payment (see `invoice.ts`);
 * - `reuse=1` (optional): the link may start any number of flows. Without it
 *   the portal tells the payer's wallet the link is single use.
 *
 * A payer can change the parameters of a link, but all that gets them is an
 * invoice for what they asked for: what was received is what the invoices say.
 *
 * The portal remembers flows (the `session` of each `hello`) while the app
 * runs, so a payer who reconnects gets the same invoice and page back. One who
 * asks to resume (`force_resume`) a flow it does not know is told
 * `session_not_found`.
 */
import { Handler, Outbox, cel, encodeLine, parseRendererMessage, ui, type Json, type JsonObject } from 'hypereffect'
import { Currencies } from '../types'
import { SESSION_NOT_FOUND, type LineStream } from './cop/session'
import { formatCopUri } from './cop/uri'
import type { Invoice } from './wasm'

/** The longest note a payer may leave, in characters. */
const MAX_NOTE_CHARS = 280
/** How many flows are remembered: the oldest is forgotten first. */
const MAX_SESSIONS = 512
const INVOICE_TTL_SECS = 15 * 60

export type LinkAmount = { sats: number } | { fiat: number; currency: Currencies }

/** What a link of the receive screen asks for. */
export interface LinkTerms {
  /** Without one, the payer chooses. */
  amount?: LinkAmount
  /** The currency the payer types the amount in, when they choose it: sats without one. */
  currency?: Currencies
  description?: string
  /** Let the payer leave a note. */
  note?: boolean
  /** Let the link start any number of flows, instead of one. */
  reuse?: boolean
}

const fiatCurrencies = (Object.values(Currencies) as string[]).filter((c) => c !== Currencies.BTC)

/** The link's fragment parameters, as the `hello` brings them back. */
export const linkParams = (terms: LinkTerms): Record<string, string> => {
  const params: Record<string, string> = {}
  if (terms.amount && 'sats' in terms.amount) {
    params.amount = String(terms.amount.sats)
  } else if (terms.amount) {
    params.amount =
      terms.amount.currency === Currencies.JPY ? terms.amount.fiat.toFixed(0) : terms.amount.fiat.toFixed(2)
    params.currency = terms.amount.currency
  } else if (terms.currency) {
    params.currency = terms.currency
  }
  if (terms.description) params.description = terms.description
  if (terms.note) params.note = '1'
  if (terms.reuse) params.reuse = '1'
  return params
}

export const portalLink = (endpoint: string, relay: string | undefined, terms: LinkTerms): string =>
  formatCopUri({ endpoint, relay, params: linkParams(terms) })

/** What a link asks for, from the parameters of the `hello`. */
interface Ask {
  amount?: LinkAmount
  currency?: Currencies
  description?: string
  note: boolean
  reuse: boolean
}

export const readAsk = (params: Record<string, string>): Ask => {
  const invalid = 'this link asks for no valid amount'
  let currency: Currencies | undefined
  if (params.currency !== undefined) {
    const code = params.currency.toUpperCase()
    if (!fiatCurrencies.includes(code)) throw new Error('this link asks for a currency the wallet does not know')
    currency = code as Currencies
  }
  let amount: LinkAmount | undefined
  if (params.amount !== undefined) {
    if (currency) {
      const fiat = Number(params.amount)
      if (!/^\d+(\.\d+)?$/.test(params.amount) || !Number.isFinite(fiat) || fiat <= 0) throw new Error(invalid)
      amount = { fiat, currency }
    } else {
      if (!/^\d+$/.test(params.amount)) throw new Error(invalid)
      const sats = Number(params.amount)
      if (!Number.isSafeInteger(sats) || sats <= 0) throw new Error(invalid)
      amount = { sats }
    }
  }
  return {
    amount,
    currency: amount ? undefined : currency,
    description: params.description || undefined,
    note: params.note === '1',
    reuse: params.reuse === '1',
  }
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

const fiatOf = (value: Json | undefined): number | undefined => {
  const fiat =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\s*\d*[.,]?\d+\s*$/.test(value)
        ? Number(value.trim().replace(',', '.'))
        : NaN
  return Number.isFinite(fiat) && fiat > 0 ? fiat : undefined
}

export const noteOf = (value: Json | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined
  const note = value.trim()
  return note ? Array.from(note).slice(0, MAX_NOTE_CHARS).join('') : undefined
}

type Status =
  { kind: 'none' } | { kind: 'error'; error: string } | { kind: 'sent'; sats: number } | { kind: 'paid'; sats: number }

interface RememberedSession {
  invoice?: Invoice
  status: Status
  at: number
}

export interface PortalDeps {
  /** Issue an invoice for this wallet; `note` is the payer's. */
  issueInvoice(params: {
    amountSat: number
    description?: string
    note?: string
    expiresInSecs: number
  }): Promise<Invoice>
  /** Sats per unit of `currency` right now; throws when there is no rate. */
  satsPerUnit(currency: Currencies): number
  /** Resolves once the invoice with this payment hash is paid, or never. */
  waitPaid(paymentHash: string, until: number): Promise<boolean>
  now?: () => number
}

/** What the payer's fiat is in sats at the rate the page was told of, while it reads as an amount. */
const IN_SATS =
  "string(s.pay.amount).replace(',', '.').matches('^[0-9]*[.]?[0-9]+$') " +
  "? '≈ ' + string(int(double(string(s.pay.amount).replace(',', '.')) * s.rate + 0.5)) + ' sat' : ''"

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

  private sats(amount: LinkAmount): number {
    if ('sats' in amount) return amount.sats
    const sats = Math.round(amount.fiat * this.deps.satsPerUnit(amount.currency))
    if (!(sats >= 1)) throw new Error('this amount is less than a sat')
    return sats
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

    let ask: Ask | undefined
    let askError: string | undefined
    try {
      ask = readAsk(hello.params)
    } catch (err) {
      askError = err instanceof Error ? err.message : String(err)
    }
    // Even a link that cannot be paid is single use unless it says otherwise.
    out.metadata({
      ...(ask?.description ? { description: ask.description } : {}),
      ...(ask?.reuse ? {} : { mode: 'single_use' }),
    })
    if (!ask) {
      this.fail(out, askError ?? 'this link cannot be paid')
      await send(out)
      return this.drain(stream)
    }

    const sendInvoice = async (invoice: Invoice) => {
      this.keep(session, (s) => (s.invoice = invoice))
      await stream.send(encodeLine('invoice', { invoice }))
    }
    const earlierInvoice = this.payable(earlier?.invoice)

    if (ask.amount) {
      // Simple: the invoice straight away, and no page. A payer back in the
      // same flow gets the same invoice, while it can be paid.
      let invoice = earlierInvoice
      if (!invoice) {
        try {
          invoice = await this.deps.issueInvoice({
            amountSat: this.sats(ask.amount),
            description: ask.description,
            expiresInSecs: INVOICE_TTL_SECS,
          })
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

    // Custom amount: ask how much, then send the invoice for it.
    const signals: JsonObject = { pay: { amount: '', note: '' } }
    if (ask.currency) {
      try {
        signals.rate = this.deps.satsPerUnit(ask.currency)
      } catch (err) {
        this.fail(out, `No exchange rate right now: ${err instanceof Error ? err.message : String(err)}`)
        await send(out)
        return this.drain(stream)
      }
    }
    out.signal(signals)
    const status = earlier?.status ?? { kind: 'none' }
    this.page(out, ask, status)
    await send(out)
    const current = ask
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
      const { action } = message
      const update = new Outbox()
      const redraw = async (next: Status) => {
        this.status(update, next)
        this.keep(session, (s) => (s.status = next))
        await send(update)
      }
      const typed = action.signal('pay.amount')
      let sats: number | undefined
      if (current.currency) {
        const fiat = fiatOf(typed)
        if (fiat !== undefined) {
          try {
            const rate = this.deps.satsPerUnit(current.currency)
            update.signal({ rate })
            sats = Math.round(fiat * rate) || undefined
          } catch (err) {
            await redraw({
              kind: 'error',
              error: `No exchange rate right now: ${err instanceof Error ? err.message : String(err)}`,
            })
            continue
          }
        }
      } else {
        sats = amountOf(typed)
      }
      if (sats === undefined) {
        const hint =
          current.currency === Currencies.JPY
            ? 'Type how much to pay, in whole JPY.'
            : current.currency
              ? `Type how much to pay, in ${current.currency}.`
              : 'Type how many sats to pay.'
        await redraw({ kind: 'error', error: hint })
        continue
      }
      let invoice: Invoice
      try {
        invoice = await this.deps.issueInvoice({
          amountSat: sats,
          description: current.description,
          note: current.note ? noteOf(action.signal('pay.note')) : undefined,
          expiresInSecs: INVOICE_TTL_SECS,
        })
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

  /** The page of a custom amount flow. */
  private page(out: Outbox, ask: Ask, status: Status) {
    out.element(ui.column('page'))
    out.element(ui.text('title').parent('page').variant('h1').text('Pay'))
    if (ask.description) out.element(ui.text('description').parent('page').text(ask.description))
    out.element(
      ui
        .input('amount')
        .parent('page')
        .variant('number')
        .label(ask.currency ? `Amount (${ask.currency})` : 'Amount (sats)')
        .placeholder(ask.currency === Currencies.JPY ? '1500' : ask.currency ? '12.50' : '1000')
        .bind('pay.amount'),
    )
    if (ask.currency) out.element(ui.text('sats').parent('page').variant('caption').text(cel(IN_SATS)))
    if (ask.note) {
      out.element(
        ui
          .input('note')
          .parent('page')
          .label('Note (optional)')
          .placeholder('A message for the payee')
          .bind('pay.note'),
      )
    }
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
