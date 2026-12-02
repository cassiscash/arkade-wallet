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
export interface ArkadeDescriptor {
    sender: string;
    refund_locktime: number;
    unilateral_claim_delay: number;
    unilateral_refund_delay: number;
    unilateral_refund_without_receiver_delay: number;
    target: string;
}
export type HtlcDescriptor = { Arkade: ArkadeDescriptor } | { [kind: string]: unknown };
/** What an HTLC locks to, as PREPARE answers and EXECUTE carry it. */
export interface InvoiceTarget {
    network: NetworkId;
    /** The claim key in the network's own format: hex for x-only and
     * compressed keys, base58 for Solana, `0x`-hex for Starknet, or a
     * BOLT11 hold invoice. */
    target: string;
}
export interface InvoiceNetwork extends InvoiceTarget {
    incoming_delta_secs?: number;
}
export interface Invoice {
    payment_hash: string;
    amount_msat: number;
    expires_at: number;
    networks: InvoiceNetwork[];
    description: string | null;
    /** Base64, at most 128 KiB; handed back with PREPARE_PAYEE and COMMIT. */
    metadata?: string;
    /** The endpoint PREPARE_PAYEE and COMMIT go to: the payee's, or its
     * gateway's when `gateway` is set. */
    iroh_peer_id?: string;
    iroh_relay?: string;
    /** Ed25519 key (iroh id) of the final payee. */
    payee?: string;
    payee_signature?: string;
    gateway?: string;
    gateway_signature?: string;
    preimage_server?: string;
    preimage_server_issuance?: unknown;
    payee_authorization?: unknown;
}
export interface Prepare {
    payment_hash: string;
    operation_id: string;
    amount_msat: number;
    outgoing_amount_msat: number;
    incoming_network: NetworkId;
    outgoing_network: NetworkId;
    incoming_expiry: number;
    outgoing_expiry: number;
}
export interface Execute {
    payment_hash: string;
    operation_id: string;
    incoming_descriptor: HtlcDescriptor;
    outgoing_target: InvoiceTarget;
}
export interface PreparePayee {
    payment_hash: string;
    network: NetworkId;
    expiry: number;
    metadata?: string | null;
}
export interface Commit {
    payment_hash: string;
    network: NetworkId;
    expiry: number;
    descriptor: HtlcDescriptor;
    metadata?: string | null;
}
export type Request =
| { Prepare: Prepare }
| { PreparePayee: PreparePayee }
| { Execute: Execute }
| { Discard: { payment_hash: string; operation_id: string } }
| { Commit: Commit }
| { Settle: { operation_id: string; preimage: string } }
| { [kind: string]: unknown };
export type FailReason = string | { OutgoingFundingRefused: string };
export type Response =
| { Prepared: { Ok: InvoiceTarget } | { Err: string } }
| { PayeePrepared: { Ok: null } | { Err: string } }
| { Executed: HtlcDescriptor }
| "Discarded"
| { Committed: string }
| "Settled"
| "Pending"
| { HopFailed: FailReason }
| { Error: string }
| { [kind: string]: unknown };
/** Answers one request; `peer` is the authenticated iroh id of the sender. */
export type HopHandler = (request: string, peer: string) => Promise<string>;
/** Takes one Cassis Order Protocol flow a client opened. */
export type OrderHandler = (stream: OrderStream) => void;
/** A router's announced hop, as routers publish them on nostr. */
export interface RouteAnnouncement {
    node_pubkey: string;
    iroh_peer_id: string;
    iroh_relay: string | null;
    from: NetworkId;
    to: NetworkId;
    fee_base_msat: number;
    fee_ppm: number;
    incoming_delta_secs: number;
    min_htlc_msat: number;
    test_money: boolean;
}
/** One route a search found: the invoice network it reaches, and its hops from the payer's. */
export interface FoundRoute {
    network: NetworkId;
    hops: RouteAnnouncement[];
}
/** Leg `i < n` funds hop `i`, leg `n` the payee. */
export interface RoutePlan {
    amounts: number[];
    expiries: number[];
}



/**
 * An iroh endpoint. In browsers it reaches peers through relays only.
 */
export class CassisEndpoint {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Bind an endpoint with the stable identity of the 32-byte
     * `secret`: the receiver key, or the key for the peer it talks to,
     * never an ephemeral one. `accept` lists the ALPNs peers may open
     * connections with (see [`hopAlpn`] and [`orderAlpn`]), served by
     * [`CassisEndpoint::serve`]; without, the endpoint only dials.
     */
    static bind(secret: Uint8Array | number[], accept?: string[] | null): Promise<CassisEndpoint>;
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
     * when given) and open the flow's stream. The client's first line is
     * its `hello`.
     */
    openOrder(peer: string, relay?: string | null): Promise<OrderStream>;
    /**
     * Answer the connections peers open, until the endpoint closes:
     * `cassis-hop` requests with `hop` and Cassis Order Protocol flows
     * with `order`. Each request is checked against `Request` before
     * `hop` sees it, and its answer against `Response`; a handler that
     * throws or answers garbage sends `Response::Error`.
     */
    serve(hop: HopHandler | undefined, order: OrderHandler | undefined): void;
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
 * One Cassis Order Protocol flow: newline-delimited hypereffect
 * messages both ways on a single stream. The same type serves both
 * sides: the wallet as a client of a merchant, and its payment portal
 * as a server.
 */
export class OrderStream {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * End the flow now.
     */
    close(): void;
    /**
     * End the flow once the other side has read what was sent (a
     * `close` message, say), or after a few seconds.
     */
    finish(): Promise<void>;
    /**
     * The next message from the other side, or `undefined` once it
     * finished the stream or closed the connection.
     */
    next(): Promise<string | undefined>;
    /**
     * Send one message, `<tag> <json object>`, with or without its line
     * feed.
     */
    send(line: string): Promise<void>;
    /**
     * The other side's endpoint id, authenticated by iroh.
     */
    readonly peer: string;
}

/**
 * Routes over announced hops, best first by fees and expected wait (see
 * `cassis_core::routing::RouteSearch`).
 */
export class RouteSearch {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * A search over `announcements` (a JSON array of
     * `RouteAnnouncement`) for routes carrying `amount_msat` from `from`
     * to any of `destinations`.
     */
    constructor(announcements: string, from: string, destinations: string[], amount_msat: number);
    /**
     * The next best route as a JSON `FoundRoute`, or `undefined` once
     * there is none left (see [`RouteSearch::none_left`]).
     */
    next(): string | undefined;
    /**
     * Why no route is left, once [`RouteSearch::next`] ran out.
     */
    noneLeft(): string;
    /**
     * Leave out the hop of `node_pubkey` from `from` to `to`.
     */
    skipHop(node_pubkey: string, from: string, to: string): void;
    /**
     * Leave out every hop of the router `node_pubkey`.
     */
    skipRouter(node_pubkey: string): void;
}

/**
 * The name a router goes by until it publishes one: two words from its key.
 */
export function autoname(node_pubkey: string): string;

/**
 * The default safety margin (seconds) of an HTLC received on `network`.
 */
export function defaultIncomingDelta(network: string): number;

/**
 * The id (public key, hex) of the endpoint a 32-byte `secret` binds, without
 * binding it.
 */
export function endpointId(secret: Uint8Array | number[]): string;

/**
 * Typical seconds one hop on `network` adds to a payment on the happy
 * path. Wallets add it over a route's hops to estimate how long paying
 * will take.
 */
export function expectedHopWait(network: string): number;

/**
 * Recent route announcements from the nostr `relays`, newest per router
 * and direction, as a JSON array of `RouteAnnouncement`.
 */
export function fetchAnnouncements(relays: string[]): Promise<string>;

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
 * network ids, a positive amount, not expired. Returns it re-serialized,
 * so callers read exactly what the Rust side would.
 */
export function parseInvoice(json: string): string;

/**
 * Validate a network id spec, returning it in canonical form.
 */
export function parseNetworkId(spec: string): string;

/**
 * Amounts and expiries of every leg of a route (a JSON array of
 * `RouteAnnouncement`, from the payer's network) delivering
 * `amount_msat` to a payee who needs `payee_delta_secs` to claim,
 * starting at `now`. Returns a JSON `RoutePlan`.
 */
export function planRoute(hops: string, amount_msat: number, payee_delta_secs: number, now: number): string;

/**
 * The `name` a router published in its nostr metadata, if any.
 */
export function routerName(announcement: string): Promise<string | undefined>;

/**
 * Sign an invoice (JSON) as its payee, the endpoint a 32-byte `secret`
 * binds (see [`CassisEndpoint::sign_invoice`]), without binding it.
 */
export function signInvoice(secret: Uint8Array | number[], json: string): string;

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
    readonly __wbg_routesearch_free: (a: number, b: number) => void;
    readonly autoname: (a: number, b: number) => [number, number, number, number];
    readonly cassisendpoint_bind: (a: number, b: number, c: number, d: number) => any;
    readonly cassisendpoint_close: (a: number) => any;
    readonly cassisendpoint_homeRelay: (a: number) => any;
    readonly cassisendpoint_hopRequest: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => any;
    readonly cassisendpoint_id: (a: number) => [number, number];
    readonly cassisendpoint_openOrder: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly cassisendpoint_serve: (a: number, b: number, c: number) => void;
    readonly cassisendpoint_signInvoice: (a: number, b: number, c: number) => [number, number, number, number];
    readonly defaultIncomingDelta: (a: number, b: number) => [number, number, number];
    readonly endpointId: (a: number, b: number) => [number, number, number, number];
    readonly expectedHopWait: (a: number, b: number) => [number, number, number];
    readonly fetchAnnouncements: (a: number, b: number) => any;
    readonly hopAlpn: () => [number, number];
    readonly intounderlyingbytesource_autoAllocateChunkSize: (a: number) => number;
    readonly intounderlyingbytesource_cancel: (a: number) => void;
    readonly intounderlyingbytesource_pull: (a: number, b: any) => any;
    readonly intounderlyingbytesource_start: (a: number, b: any) => void;
    readonly intounderlyingbytesource_type: (a: number) => number;
    readonly intounderlyingsink_abort: (a: number, b: any) => any;
    readonly intounderlyingsink_close: (a: number) => any;
    readonly intounderlyingsink_write: (a: number, b: any) => any;
    readonly intounderlyingsource_cancel: (a: number) => void;
    readonly intounderlyingsource_pull: (a: number, b: any) => any;
    readonly orderAlpn: () => [number, number];
    readonly orderstream_close: (a: number) => void;
    readonly orderstream_finish: (a: number) => any;
    readonly orderstream_next: (a: number) => any;
    readonly orderstream_peer: (a: number) => [number, number];
    readonly orderstream_send: (a: number, b: number, c: number) => any;
    readonly parseInvoice: (a: number, b: number) => [number, number, number, number];
    readonly parseNetworkId: (a: number, b: number) => [number, number, number, number];
    readonly planRoute: (a: number, b: number, c: number, d: number, e: number) => [number, number, number, number];
    readonly routerName: (a: number, b: number) => any;
    readonly routesearch_new: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number, number];
    readonly routesearch_next: (a: number) => [number, number, number];
    readonly routesearch_noneLeft: (a: number) => [number, number];
    readonly routesearch_skipHop: (a: number, b: number, c: number, d: number, e: number, f: number, g: number) => [number, number];
    readonly routesearch_skipRouter: (a: number, b: number, c: number) => [number, number];
    readonly signInvoice: (a: number, b: number, c: number, d: number) => [number, number, number, number];
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly rustsecp256k1_v0_11_context_create: (a: number) => number;
    readonly rustsecp256k1_v0_11_context_destroy: (a: number) => void;
    readonly rustsecp256k1_v0_11_default_error_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_11_default_illegal_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_14_context_create: (a: number) => number;
    readonly rustsecp256k1_v0_14_context_destroy: (a: number) => void;
    readonly rustsecp256k1_v0_14_default_error_callback_fn: (a: number, b: number) => void;
    readonly rustsecp256k1_v0_14_default_illegal_callback_fn: (a: number, b: number) => void;
    readonly task_worker_entry_point: (a: number) => [number, number];
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___js_sys_74b10467f3b1ddfb___Function_fn_wasm_bindgen_a64c80d5116b4125___JsValue_____wasm_bindgen_a64c80d5116b4125___sys__Undefined___js_sys_74b10467f3b1ddfb___Function_fn_wasm_bindgen_a64c80d5116b4125___JsValue_____wasm_bindgen_a64c80d5116b4125___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___wasm_bindgen_a64c80d5116b4125___JsValue__core_6c1206e26a8948b0___result__Result_____wasm_bindgen_a64c80d5116b4125___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___wasm_bindgen_a64c80d5116b4125___JsValue______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___wasm_bindgen_a64c80d5116b4125___JsValue______true__1_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___wasm_bindgen_a64c80d5116b4125___JsValue______true__1__46: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___wasm_bindgen_a64c80d5116b4125___JsValue______true__1__49: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___web_sys_381c43703860c0e4___features__gen_CloseEvent__CloseEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___web_sys_381c43703860c0e4___features__gen_Event__Event______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke___web_sys_381c43703860c0e4___features__gen_MessageEvent__MessageEvent______true_: (a: number, b: number, c: any) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke_______true_: (a: number, b: number) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke_______true__1_: (a: number, b: number) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke_______true__2_: (a: number, b: number) => void;
    readonly wasm_bindgen_a64c80d5116b4125___convert__closures_____invoke_______true__3_: (a: number, b: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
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
