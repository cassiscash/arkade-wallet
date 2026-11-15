/**
 * One Cassis Order Protocol flow, as the client sees it: the surfaces the
 * server draws, the invoice it asks the payer to pay and the money it offers.
 *
 * The session only keeps state and speaks the protocol; drawing surfaces and
 * moving money belong to the screen. Server messages are applied in order, as
 * the stream delivers them.
 */
import { evaluateDeep, setAt, type EvalContext, type Json, type JsonObject, type Scope } from './data'

export const COP_VERSION = 'v1.0'

export interface CopComponent {
  id: string
  component: string
  [property: string]: unknown
}

export interface Surface {
  id: string
  sendDataModel: boolean
  components: Record<string, CopComponent>
  model: Json
}

export interface InvoiceMessage {
  invoice: string
  memo?: string
}

export interface InvoiceRequestMessage {
  amount: string
  currency: string
  memo?: string
  expiresIn?: string
}

export type SessionStatus = 'open' | 'closed' | 'failed'

export interface SessionState {
  status: SessionStatus
  error?: string
  /** In creation order. */
  surfaces: Surface[]
  /** The latest invoice; a later one replaces an earlier unpaid one. */
  invoice?: InvoiceMessage
  /** Bumped on every invoice, so the same invoice sent twice still shows again. */
  invoiceSeq: number
  invoiceRequest?: InvoiceRequestMessage
  invoiceRequestSeq: number
}

/** The transport side: one newline-delimited JSON stream. */
export interface MessageStream {
  send(message: string): Promise<void>
  /** The next message, `undefined` once the server ended the flow. */
  next(): Promise<string | undefined>
  close(): void
}

type Listener = (state: SessionState) => void

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isComponent = (value: unknown): value is CopComponent =>
  isObject(value) &&
  typeof value.id === 'string' &&
  typeof value.component === 'string' &&
  value.component !== 'Surface'

export class CopSession {
  private state: SessionState = { status: 'open', surfaces: [], invoiceSeq: 0, invoiceRequestSeq: 0 }
  private listeners = new Set<Listener>()

  constructor(private readonly stream: MessageStream) {}

  getState = (): SessionState => this.state

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(change: Partial<SessionState>) {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener(this.state)
  }

  private updateSurface(id: string, change: (surface: Surface) => Surface) {
    this.set({ surfaces: this.state.surfaces.map((surface) => (surface.id === id ? change(surface) : surface)) })
  }

  /** Read and apply server messages until the flow ends. */
  async run(): Promise<void> {
    try {
      for (;;) {
        const line = await this.stream.next()
        if (line === undefined) break
        this.apply(line)
        if (this.state.status !== 'open') return
      }
      if (this.state.status === 'open') this.set({ status: 'closed' })
    } catch (err) {
      if (this.state.status === 'open') this.fail(err instanceof Error ? err.message : String(err))
    }
  }

  private fail(error: string) {
    this.set({ status: 'failed', error })
    this.stream.close()
  }

  /** Apply one server message. Exposed for tests. */
  apply(line: string) {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (!isObject(message)) return
    if (message.version !== COP_VERSION) {
      return this.fail(`unsupported protocol version ${String(message.version)}`)
    }
    if (isObject(message.createSurface)) this.createSurface(message.createSurface)
    else if (isObject(message.updateComponents)) this.updateComponents(message.updateComponents)
    else if (isObject(message.updateDataModel)) this.updateDataModel(message.updateDataModel)
    else if (isObject(message.deleteSurface)) this.deleteSurface(message.deleteSurface)
    else if (isObject(message.invoice)) this.receiveInvoice(message.invoice)
    else if (isObject(message.invoiceRequest)) this.receiveInvoiceRequest(message.invoiceRequest)
  }

  private createSurface(body: Record<string, unknown>) {
    if (typeof body.surfaceId !== 'string') return
    const surface: Surface = {
      id: body.surfaceId,
      sendDataModel: body.sendDataModel === true,
      components: {},
      model: isObject(body.dataModel) ? (body.dataModel as JsonObject) : {},
    }
    for (const component of Array.isArray(body.components) ? body.components : []) {
      if (isComponent(component)) surface.components[component.id] = component
    }
    // Creating an existing surface again is a server error; drawing the newer
    // one is the least surprising way to survive it.
    this.set({ surfaces: [...this.state.surfaces.filter((s) => s.id !== surface.id), surface] })
  }

  private updateComponents(body: Record<string, unknown>) {
    if (typeof body.surfaceId !== 'string' || !Array.isArray(body.components)) return
    const components = body.components.filter(isComponent)
    this.updateSurface(body.surfaceId, (surface) => {
      const next = { ...surface.components }
      for (const component of components) next[component.id] = component
      return { ...surface, components: next }
    })
  }

  private updateDataModel(body: Record<string, unknown>) {
    if (typeof body.surfaceId !== 'string' || !('value' in body)) return
    const path = typeof body.path === 'string' ? body.path : '/'
    this.updateSurface(body.surfaceId, (surface) => ({
      ...surface,
      model: setAt(surface.model, path, (body.value ?? null) as Json),
    }))
  }

  private deleteSurface(body: Record<string, unknown>) {
    this.set({ surfaces: this.state.surfaces.filter((surface) => surface.id !== body.surfaceId) })
  }

  private receiveInvoice(body: Record<string, unknown>) {
    if (typeof body.invoice !== 'string') return
    this.set({
      invoice: { invoice: body.invoice, memo: typeof body.memo === 'string' ? body.memo : undefined },
      invoiceSeq: this.state.invoiceSeq + 1,
    })
  }

  private receiveInvoiceRequest(body: Record<string, unknown>) {
    if (typeof body.amount !== 'string' || typeof body.currency !== 'string') return
    this.set({
      invoiceRequest: {
        amount: body.amount,
        currency: body.currency,
        memo: typeof body.memo === 'string' ? body.memo : undefined,
        expiresIn: typeof body.expiresIn === 'string' ? body.expiresIn : undefined,
      },
      invoiceRequestSeq: this.state.invoiceRequestSeq + 1,
    })
  }

  /** Two-way binding: the payer edited an input. Local only, sends nothing. */
  setValue(surfaceId: string, pointer: string, value: Json) {
    this.updateSurface(surfaceId, (surface) => ({ ...surface, model: setAt(surface.model, pointer, value) }))
  }

  /** The payer used a component with a server action. */
  async sendAction(args: {
    surfaceId: string
    sourceComponentId: string
    event: { name?: unknown; context?: unknown }
    scope: Scope
    locale?: string
  }) {
    const surface = this.state.surfaces.find((s) => s.id === args.surfaceId)
    if (!surface || typeof args.event.name !== 'string') return
    const ctx: EvalContext = { model: surface.model, scope: args.scope, locale: args.locale }
    const context = isObject(args.event.context) ? evaluateDeep(args.event.context, ctx) : {}
    const action: Record<string, unknown> = {
      name: args.event.name,
      surfaceId: surface.id,
      sourceComponentId: args.sourceComponentId,
      timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      context,
    }
    if (surface.sendDataModel) action.dataModel = surface.model
    await this.send({ action })
  }

  /** Answer an `invoiceRequest` with an invoice of this wallet's. */
  async sendInvoice(invoice: string) {
    this.set({ invoiceRequest: undefined })
    await this.send({ invoice: { invoice } })
  }

  dismissInvoiceRequest() {
    this.set({ invoiceRequest: undefined })
  }

  private async send(message: Record<string, unknown>) {
    if (this.state.status !== 'open') throw new Error('the order flow is closed')
    await this.stream.send(JSON.stringify({ version: COP_VERSION, ...message }))
  }

  close() {
    if (this.state.status === 'open') this.set({ status: 'closed' })
    this.stream.close()
  }
}
