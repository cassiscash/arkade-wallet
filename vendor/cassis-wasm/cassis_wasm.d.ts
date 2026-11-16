/* tslint:disable */
/* eslint-disable */
/**
 * The `ReadableStreamType` enum.
 *
 * *This API requires the following crate features to be activated: `ReadableStreamType`*
 */

export type ReadableStreamType = "bytes";

/** Canonical network id: `arkade`, `arkade::mutinynet`, `arkade::<host>`, ... */
export type NetworkId = string;
export type HtlcTarget =
| { XOnlyPubKey: string }
| { PubKey: string }
| { LightningInvoice: string };
export type HtlcDescriptor =
| {
    Arkade: {
        sender: string;
        refund_locktime: number;
        unilateral_claim_delay: number;
        unilateral_refund_delay: number;
        unilateral_refund_without_receiver_delay: number;
        target: string;
    };
}
| { [kind: string]: unknown };
export interface InvoiceNetwork {
    network: NetworkId;
    target: HtlcTarget;
    incoming_delta_secs?: number;
}
export interface Invoice {
    payment_hash: string;
    amount_msat: number;
    expires_at: number;
    networks: InvoiceNetwork[];
    description: string | null;
    /** Base64, at most 128 KiB; handed back with PREPARE and COMMIT. */
    metadata?: string;
    /** The payee's endpoint, or its gateway's when `gateway` is set:
     * PREPARE and COMMIT go to the gateway then. */
    iroh_peer_id?: string;
    iroh_relay?: string;
    /** Ed25519 key (iroh id) of the final payee. */
    payee?: string;
    /** Ed25519 by `payee`, hex; see `signInvoice`. */
    payee_signature?: string;
    /** Ed25519 key (iroh id) of the gateway paid in the payee's place. */
    gateway?: string;
    /** Ed25519 by `gateway`, hex, over everything but the signatures. */
    gateway_signature?: string;
    /** On invoices a gateway issued alone, under `payee_authorization`. */
    preimage_server?: string;
    preimage_server_issuance?: unknown;
    payee_authorization?: unknown;
}
export interface Commit {
    payment_hash: string;
    network: NetworkId;
    expiry: number;
    descriptor: HtlcDescriptor;
    metadata?: string;
}
/** Announces the payee's HTLC before anything is funded. */
export interface PreparePayee {
    payment_hash: string;
    network: NetworkId;
    expiry: number;
    metadata?: string;
}
/** Only PreparePayee and COMMIT are used without routers; the other
 * requests are routing. */
export type Request =
| { PreparePayee: PreparePayee }
| { Commit: Commit }
| { [kind: string]: unknown };
export type Response =
| { PayeePrepared: { Ok: null } | { Err: string } }
| { Committed: string }
| "Pending"
| { Error: string }
| { [kind: string]: unknown };
/** Answers one request; `peer` is the authenticated iroh id of the sender. */
export type HopHandler = (request: string, peer: string) => Promise<string>;



/**
 * An iroh endpoint. In browsers it reaches peers through relays only.
 */
export class CassisEndpoint {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Bind an endpoint. With a 32-byte `secret` it has that stable
     * identity and accepts `cassis-hop` requests (see
     * [`CassisEndpoint::serve_hop`]); without, it is an ephemeral
     * client-only endpoint.
     */
    static bind(secret?: Uint8Array | null): Promise<CassisEndpoint>;
    /**
     * Close the endpoint: connections drop and peers can no longer
     * reach it.
     */
    close(): Promise<void>;
    /**
     * The relay peers can reach this endpoint through, once known
     * (waits up to 10s), or `undefined`.
     */
    homeRelay(): Promise<string | undefined>;
    /**
     * Send one `cassis-hop` request (JSON of a `Request`) to `peer` and
     * return its JSON `Response`. Both are checked against the
     * `cassis-core` types.
     */
    hopRequest(peer: string, relay: string | null | undefined, request: string): Promise<string>;
    /**
     * Open a Cassis Order Protocol flow: dial `peer` (through `relay`
     * when given), open the flow's stream and send `handshake` as its
     * first line.
     */
    openOrder(peer: string, relay: string | null | undefined, handshake: string): Promise<OrderStream>;
    /**
     * Answer `cassis-hop` requests until the endpoint closes. Needs an
     * endpoint bound with a secret. Each request is checked against
     * `Request` before `handler` sees it, and the handler's answer
     * against `Response`; a handler that throws or answers garbage
     * sends `Response::Error`.
     */
    serveHop(handler: HopHandler): void;
    /**
     * Sign an invoice (JSON) as its payee, this endpoint: its
     * `iroh_peer_id` must be this endpoint, or the invoice must come
     * from a gateway that issued it for this endpoint as `payee`. Sets
     * `payee`; returns it signed.
     */
    signInvoice(json: string): string;
    /**
     * This endpoint's id (its public key, hex).
     */
    readonly id: string;
}

export class IntoUnderlyingByteSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableByteStreamController): Promise<any>;
    start(controller: ReadableByteStreamController): void;
    readonly autoAllocateChunkSize: number;
    readonly type: ReadableStreamType;
}

export class IntoUnderlyingSink {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    abort(reason: any): Promise<any>;
    close(): Promise<any>;
    write(chunk: any): Promise<any>;
}

export class IntoUnderlyingSource {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    cancel(): void;
    pull(controller: ReadableStreamDefaultController): Promise<any>;
}

/**
 * One Cassis Order Protocol flow: newline-delimited JSON both ways on
 * a single stream.
 */
export class OrderStream {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * End the flow.
     */
    close(): void;
    /**
     * The next message from the server, or `undefined` once the server
     * finished the stream or closed the connection.
     */
    next(): Promise<string | undefined>;
    /**
     * Send one message (a JSON object, without newlines).
     */
    send(message: string): Promise<void>;
    /**
     * The server's endpoint id, authenticated by iroh.
     */
    readonly peer: string;
}

/**
 * The default safety margin (seconds) of an HTLC received on `network`.
 */
export function defaultIncomingDelta(network: string): number;

/**
 * The `cassis-hop` ALPN, as a string.
 */
export function hopAlpn(): string;

/**
 * The Cassis Order Protocol ALPN, as a string.
 */
export function orderAlpn(): string;

/**
 * Parse and check an invoice: well-formed JSON in the `cassis-core`
 * shape, signed as its kind requires (see `Invoice::verify`), valid
 * network ids, a
 * positive amount, not expired. Returns it re-serialized, so callers
 * read exactly what the Rust side would.
 */
export function parseInvoice(json: string): string;

/**
 * Validate a network id spec, returning it unchanged.
 */
export function parseNetworkId(spec: string): string;

/**
 * Entry point invoked by JavaScript in a worker.
 */
export function task_worker_entry_point(ptr: number): void;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_cassisendpoint_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingbytesource_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsink_free: (a: number, b: number) => void;
    readonly __wbg_intounderlyingsource_free: (a: number, b: number) => void;
    readonly __wbg_orderstream_free: (a: number, b: number) => void;
    readonly cassisendpoint_bind: (a: number, b: number) => number;
    readonly cassisendpoint_close: (a: number) => number;
    readonly cassisendpoint_homeRelay: (a: number) => number;
    readonly cassisendpoint_hopRequest: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly cassisendpoint_id: (a: number, b: number) => void;
    readonly cassisendpoint_openOrder: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => number;
    readonly cassisendpoint_serveHop: (a: number, b: number) => void;
    readonly cassisendpoint_signInvoice: (a: number, b: number, c: number, d: number) => void;
    readonly defaultIncomingDelta: (a: number, b: number, c: number) => void;
    readonly hopAlpn: (a: number) => void;
    readonly intounderlyingbytesource_autoAllocateChunkSize: (a: number) => number;
    readonly intounderlyingbytesource_cancel: (a: number) => void;
    readonly intounderlyingbytesource_pull: (a: number, b: number) => number;
    readonly intounderlyingbytesource_start: (a: number, b: number) => void;
    readonly intounderlyingbytesource_type: (a: number) => number;
    readonly intounderlyingsink_abort: (a: number, b: number) => number;
    readonly intounderlyingsink_close: (a: number) => number;
    readonly intounderlyingsink_write: (a: number, b: number) => number;
    readonly intounderlyingsource_cancel: (a: number) => void;
    readonly intounderlyingsource_pull: (a: number, b: number) => number;
    readonly orderAlpn: (a: number) => void;
    readonly orderstream_close: (a: number) => void;
    readonly orderstream_next: (a: number) => number;
    readonly orderstream_peer: (a: number, b: number) => void;
    readonly orderstream_send: (a: number, b: number, c: number) => number;
    readonly parseInvoice: (a: number, b: number, c: number) => void;
    readonly parseNetworkId: (a: number, b: number, c: number) => void;
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly rustsecp256k1_v0_11_context_create: (a: number) => number;
    readonly rustsecp256k1_v0_11_context_destroy: (a: number) => void;
    readonly rustsecp256k1_v0_11_default_error_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_11_default_illegal_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_14_context_create: (a: number) => number;
    readonly rustsecp256k1_v0_14_context_destroy: (a: number) => void;
    readonly rustsecp256k1_v0_14_default_error_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_14_default_illegal_callback_fn: (a: number, b: number) => void;
    readonly task_worker_entry_point: (a: number, b: number) => void;
    readonly __wasm_bindgen_func_elem_11316: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_11318: (a: number, b: number, c: number, d: number) => void;
    readonly __wasm_bindgen_func_elem_2132: (a: number, b: number, c: number) => void;
    readonly __wasm_bindgen_func_elem_3922: (a: number, b: number, c: number) => void;
    readonly __wasm_bindgen_func_elem_5058: (a: number, b: number, c: number) => void;
    readonly __wasm_bindgen_func_elem_3784: (a: number, b: number) => void;
    readonly __wasm_bindgen_func_elem_4520: (a: number, b: number) => void;
    readonly __wasm_bindgen_func_elem_4557: (a: number, b: number) => void;
    readonly __wasm_bindgen_func_elem_9012: (a: number, b: number) => void;
    readonly __wbindgen_export: (a: number, b: number) => number;
    readonly __wbindgen_export2: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export3: (a: number) => void;
    readonly __wbindgen_export4: (a: number, b: number) => void;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export5: (a: number, b: number, c: number) => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
