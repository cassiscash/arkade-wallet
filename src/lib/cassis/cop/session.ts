/**
 * One Cassis Order Protocol flow, as the client sees it: the hypereffect page
 * the server streams, and the COP messages around it (`invoice`,
 * `invoicerequest`, the `close` reason, the metadata's `mode`), as freya-cop's
 * `CopSession` handles them.
 *
 * The page is hypereffect's renderer core (`hypereffect/client`): it keeps the
 * element tree and the signals, evaluates CEL and runs handlers. This class
 * only speaks the protocol; drawing the page and moving money belong to the
 * screen. Lines are applied in the order the stream delivers them.
 */
import { Session, type ResolvedTree } from 'hypereffect/client'
import { encodeLine, parseLine, type Json, type JsonObject, type Metadata } from 'hypereffect'
import type { CopUri } from './uri'

/** The reason a server gives when it cannot resume a session the client asked it to. */
export const SESSION_NOT_FOUND = 'session_not_found'

/** The transport: one stream of newline-delimited messages. */
export interface LineStream {
  send(line: string): Promise<void>
  /** The next line, `undefined` once the server ended the flow. */
  next(): Promise<string | undefined>
  close(): void
}

/** An `invoicerequest`: the server offers money and asks for an invoice to pay it with. */
export interface InvoiceRequest {
  amountSat: number
  description?: string
}

export type CopEvent =
  /** The server asks to be paid this Cassis invoice. COP never looks inside. */
  | { kind: 'invoice'; invoice: JsonObject }
  | { kind: 'invoicerequest'; request: InvoiceRequest }
  /** A button asked to open a URL; the wallet decides whether and how. */
  | { kind: 'open'; url: string }

export type CopStatus = 'open' | 'closed'

export interface CopState {
  status: CopStatus
  /** The server's `close` reason, or why the transport ended. */
  closeReason?: string
  /** Whether the server sent its metadata. A server may never send it. */
  hasMetadata: boolean
  /** Counts changes, so views redraw. */
  revision: number
}

/** The `hello` object: the fragment parameters as `params`, the `session`, and `force_resume` when reopening. */
export const helloFor = (uri: CopUri, session: string, forceResume: boolean): JsonObject => {
  const hello: JsonObject = {}
  if (Object.keys(uri.params).length) hello.params = { ...uri.params }
  hello.session = session
  if (forceResume) hello.force_resume = true
  return hello
}

export const parseInvoiceRequest = (body: JsonObject): InvoiceRequest | undefined => {
  const amount = body.amount
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) return undefined
  return {
    amountSat: amount,
    ...(typeof body.description === 'string' ? { description: body.description } : {}),
  }
}

type Listener = () => void

export class CopSession {
  readonly page: Session
  private state: CopState = { status: 'open', hasMetadata: false, revision: 0 }
  private listeners = new Set<Listener>()
  private eventListeners = new Set<(event: CopEvent) => void>()

  constructor(
    private readonly stream: LineStream,
    readonly uri: CopUri,
    /** This flow's `session`, to keep so it can be reopened. */
    readonly session: string,
    private readonly forceResume: boolean,
  ) {
    this.page = new Session({
      send: (line) => {
        this.stream.send(line).catch((err) => this.end(err instanceof Error ? err.message : String(err)))
      },
      onUpdate: (changes) => this.set({ hasMetadata: this.state.hasMetadata || changes.metadata }),
      onDiagnostic: () => {},
      onOpen: (url) => this.emit({ kind: 'open', url }),
      onClose: (close) => this.end(close.reason),
    })
  }

  getState = (): CopState => this.state

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onEvent(listener: (event: CopEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  private set(change: Partial<CopState>) {
    this.state = { ...this.state, ...change, revision: this.state.revision + 1 }
    for (const listener of this.listeners) listener()
  }

  private emit(event: CopEvent) {
    for (const listener of this.eventListeners) listener(event)
  }

  /** What to show as the server's name: what it calls itself, else what the URI says. */
  get name(): string | undefined {
    return this.page.metadata.name ?? this.uri.params.name
  }

  get metadata(): Metadata {
    return this.page.metadata
  }

  /** The URI that opened this flow starts one flow only, as the server's metadata says. */
  get singleUse(): boolean {
    return this.page.metadata.mode === 'single_use'
  }

  tree(): ResolvedTree[] {
    return this.page.tree()
  }

  /** The signal at `path`, as a bound control shows it. */
  value(path: string): Json | undefined {
    return this.page.value(path)
  }

  /** Send the `hello`, then read and apply server lines until the flow ends. */
  async run(): Promise<void> {
    this.page.start(helloFor(this.uri, this.session, this.forceResume))
    try {
      for (;;) {
        const line = await this.stream.next()
        if (line === undefined) break
        this.receive(line)
        if (this.state.status !== 'open') return
      }
      this.end()
    } catch (err) {
      this.end(err instanceof Error ? err.message : String(err))
    }
  }

  /** Apply one server line. Exposed for tests. */
  receive(line: string) {
    let tag: string
    let body: JsonObject
    try {
      ;({ tag, body } = parseLine(line))
    } catch {
      // Invalid messages are ignored.
      return
    }
    if (tag === 'invoice') {
      const invoice = body.invoice
      if (typeof invoice === 'object' && invoice !== null && !Array.isArray(invoice)) {
        this.emit({ kind: 'invoice', invoice })
      }
    } else if (tag === 'invoicerequest') {
      const request = parseInvoiceRequest(body)
      if (request) this.emit({ kind: 'invoicerequest', request })
    } else {
      this.page.receiveMessage(tag, body)
    }
  }

  /** A bound control changed. */
  write(path: string, value: Json) {
    this.page.write(path, value)
  }

  /** The user operated a control: runs its handler, which may send an action. */
  trigger(id: string, event: string): boolean {
    return this.page.trigger(id, event)
  }

  /** Answer an `invoicerequest` with the invoice made for it. */
  async sendInvoice(invoice: JsonObject) {
    if (this.state.status !== 'open') throw new Error('the order flow is closed')
    await this.stream.send(encodeLine('invoice', { invoice }))
  }

  private end(reason?: string) {
    if (this.state.status !== 'open') return
    this.page.close()
    this.stream.close()
    this.set({ status: 'closed', closeReason: reason })
  }

  close() {
    this.end()
  }
}
