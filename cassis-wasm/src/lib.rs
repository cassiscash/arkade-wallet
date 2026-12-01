//! Browser bindings for the wallet's Cassis support.
//!
//! The wallet keeps its own payer and payee logic and its own Arkade HTLCs
//! (`src/lib/cassis`); this crate gives it what has no JS equivalent:
//!
//! * an iroh [`CassisEndpoint`] (relay-only in browsers), to send
//!   `cassis-hop` requests to routers and payees, to answer PREPARE_PAYEE
//!   and COMMIT as a payee, to open Cassis Order Protocol flows to a
//!   merchant and to serve them from the wallet's own payment portal;
//! * the wire types, parsed and checked by `cassis-core` so the JS side
//!   cannot drift from the Rust protocol: every request leaving and every
//!   response arriving goes through [`Request`] / [`Response`];
//! * routes: the announcements routers publish on nostr, the search for
//!   routes over them and the plan of a route's amounts and expiries.
//!
//! Everything crosses the boundary as JSON strings in the serde shape of
//! the `cassis-core` types; the custom TypeScript section below describes
//! them.

use cassis_core::protocol::{Invoice, Request, Response};
use cassis_core::routing::{self, HopId, RouteAnnouncement};
use cassis_core::{NetworkId, XOnlyPubKey, unix_now};
use futures::lock::Mutex;
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh::{Endpoint, EndpointAddr, PublicKey, RelayUrl, SecretKey};
use n0_future::time::timeout;
use serde::Serialize;
use std::rc::Rc;
use std::str::FromStr;
use std::time::Duration;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{future_to_promise, spawn_local};

/// ALPN of the Cassis Order Protocol.
pub const ORDER_ALPN: &[u8] = b"cassis-order";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// Same bound as the native transport: EXECUTE and COMMIT answer
/// `Pending` rather than wait, so answers are quick.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
/// A single COP line (one hypereffect message) may not grow past this.
const MAX_LINE_BYTES: usize = 1024 * 1024;
/// How long a finished order flow waits for the peer to read the last
/// lines before hanging up.
const LINGER: Duration = Duration::from_secs(5);

#[wasm_bindgen(typescript_custom_section)]
const TS_TYPES: &'static str = r#"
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
"#;

fn js_error(message: impl std::fmt::Display) -> JsValue {
    JsError::new(&message.to_string()).into()
}

fn to_json(value: &impl Serialize) -> Result<String, JsValue> {
    serde_json::to_string(value).map_err(js_error)
}

fn msat(value: f64) -> Result<u64, JsValue> {
    if value.is_finite() && value >= 0. && value.fract() == 0. && value <= u64::MAX as f64 {
        Ok(value as u64)
    } else {
        Err(js_error(format!("{value} is not an amount")))
    }
}

fn endpoint_addr(peer: &str, relay: Option<&str>) -> Result<EndpointAddr, String> {
    let id = PublicKey::from_str(peer).map_err(|e| format!("peer id {peer}: {e}"))?;
    let mut addr = EndpointAddr::new(id);
    if let Some(relay) = relay {
        addr = addr
            .with_relay_url(RelayUrl::from_str(relay).map_err(|e| format!("relay {relay}: {e}"))?);
    }
    Ok(addr)
}

/// Parse and check an invoice: well-formed JSON in the `cassis-core`
/// shape, signed as its kind requires (see `Invoice::verify`), valid
/// network ids, a positive amount, not expired. Returns it re-serialized,
/// so callers read exactly what the Rust side would.
#[wasm_bindgen(js_name = parseInvoice, unchecked_return_type = "string")]
pub fn parse_invoice(json: &str) -> Result<String, JsValue> {
    let invoice: Invoice =
        serde_json::from_str(json).map_err(|e| js_error(format!("invalid invoice: {e}")))?;
    invoice.verify().map_err(js_error)?;
    for entry in &invoice.body.networks {
        NetworkId::parse(&entry.target.network().0).map_err(js_error)?;
    }
    if invoice.body.amount_msat == 0 {
        return Err(js_error("invoice amount is zero"));
    }
    if invoice.body.expires_at <= unix_now() {
        return Err(js_error("invoice expired"));
    }
    if invoice.body.networks.is_empty() {
        return Err(js_error("invoice names no network"));
    }
    to_json(&invoice)
}

/// Validate a network id spec, returning it in canonical form.
#[wasm_bindgen(js_name = parseNetworkId)]
pub fn parse_network_id(spec: &str) -> Result<String, JsValue> {
    NetworkId::parse(spec).map(|id| id.0).map_err(js_error)
}

/// The default safety margin (seconds) of an HTLC received on `network`.
#[wasm_bindgen(js_name = defaultIncomingDelta)]
pub fn default_incoming_delta(network: &str) -> Result<u32, JsValue> {
    let id = NetworkId::parse(network).map_err(js_error)?;
    Ok(id.default_incoming_delta() as u32)
}

/// Typical seconds one hop on `network` adds to a payment on the happy
/// path. Wallets add it over a route's hops to estimate how long paying
/// will take.
#[wasm_bindgen(js_name = expectedHopWait)]
pub fn expected_hop_wait(network: &str) -> Result<u32, JsValue> {
    let id = NetworkId::parse(network).map_err(js_error)?;
    Ok(id.expected_wait_secs() as u32)
}

/// The id (public key, hex) of the endpoint a 32-byte `secret` binds, without
/// binding it.
#[wasm_bindgen(js_name = endpointId)]
pub fn endpoint_id(secret: Vec<u8>) -> Result<String, JsValue> {
    let secret: [u8; 32] = secret
        .try_into()
        .map_err(|_| js_error("endpoint secret must be 32 bytes"))?;
    Ok(SecretKey::from(secret).public().to_string())
}

/// Sign an invoice (JSON) as its payee, the endpoint a 32-byte `secret`
/// binds (see [`CassisEndpoint::sign_invoice`]), without binding it.
#[wasm_bindgen(js_name = signInvoice, unchecked_return_type = "string")]
pub fn sign_invoice(secret: Vec<u8>, json: &str) -> Result<String, JsValue> {
    let secret: [u8; 32] = secret
        .try_into()
        .map_err(|_| js_error("endpoint secret must be 32 bytes"))?;
    let mut invoice: Invoice =
        serde_json::from_str(json).map_err(|e| js_error(format!("invalid invoice: {e}")))?;
    invoice.sign_as_payee(&secret).map_err(js_error)?;
    to_json(&invoice)
}

/// The `cassis-hop` ALPN, as a string.
#[wasm_bindgen(js_name = hopAlpn)]
pub fn hop_alpn() -> String {
    String::from_utf8_lossy(cassis_core::protocol::ALPN).into_owned()
}

/// The Cassis Order Protocol ALPN, as a string.
#[wasm_bindgen(js_name = orderAlpn)]
pub fn order_alpn() -> String {
    String::from_utf8_lossy(ORDER_ALPN).into_owned()
}

/// Recent route announcements from the nostr `relays`, newest per router
/// and direction, as a JSON array of `RouteAnnouncement`.
#[wasm_bindgen(js_name = fetchAnnouncements, unchecked_return_type = "Promise<string>")]
pub fn fetch_announcements(relays: Vec<String>) -> js_sys::Promise {
    future_to_promise(async move {
        let announcements = routing::fetch_announcements(&relays)
            .await
            .map_err(js_error)?;
        Ok(JsValue::from_str(&to_json(&announcements)?))
    })
}

/// The `name` a router published in its nostr metadata, if any.
#[wasm_bindgen(js_name = routerName, unchecked_return_type = "Promise<string | undefined>")]
pub fn router_name(announcement: String) -> js_sys::Promise {
    future_to_promise(async move {
        let announcement: RouteAnnouncement = serde_json::from_str(&announcement)
            .map_err(|e| js_error(format!("invalid announcement: {e}")))?;
        Ok(announcement
            .name()
            .await
            .map(|name| JsValue::from_str(&name))
            .unwrap_or(JsValue::UNDEFINED))
    })
}

/// The name a router goes by until it publishes one: two words from its key.
#[wasm_bindgen]
pub fn autoname(node_pubkey: &str) -> Result<String, JsValue> {
    let key = node_pubkey.parse::<XOnlyPubKey>().map_err(js_error)?;
    Ok(routing::autoname(&key))
}

/// Amounts and expiries of every leg of a route (a JSON array of
/// `RouteAnnouncement`, from the payer's network) delivering
/// `amount_msat` to a payee who needs `payee_delta_secs` to claim,
/// starting at `now`. Returns a JSON `RoutePlan`.
#[wasm_bindgen(js_name = planRoute, unchecked_return_type = "string")]
pub fn plan_route(
    hops: &str,
    amount_msat: f64,
    payee_delta_secs: f64,
    now: f64,
) -> Result<String, JsValue> {
    let hops: Vec<RouteAnnouncement> =
        serde_json::from_str(hops).map_err(|e| js_error(format!("invalid route: {e}")))?;
    let plan = routing::plan_route(
        &hops,
        msat(amount_msat)?,
        msat(payee_delta_secs)?,
        msat(now)?,
    )
    .map_err(js_error)?;
    #[derive(Serialize)]
    struct Plan {
        amounts: Vec<u64>,
        expiries: Vec<u64>,
    }
    to_json(&Plan {
        amounts: plan.amounts,
        expiries: plan.expiries,
    })
}

/// Routes over announced hops, best first by fees and expected wait (see
/// `cassis_core::routing::RouteSearch`).
#[wasm_bindgen]
pub struct RouteSearch {
    search: routing::RouteSearch,
}

#[wasm_bindgen]
impl RouteSearch {
    /// A search over `announcements` (a JSON array of
    /// `RouteAnnouncement`) for routes carrying `amount_msat` from `from`
    /// to any of `destinations`.
    #[wasm_bindgen(constructor)]
    pub fn new(
        announcements: &str,
        from: &str,
        destinations: Vec<String>,
        amount_msat: f64,
    ) -> Result<RouteSearch, JsValue> {
        let announcements: Vec<RouteAnnouncement> = serde_json::from_str(announcements)
            .map_err(|e| js_error(format!("invalid announcements: {e}")))?;
        let from = NetworkId::parse(from).map_err(js_error)?;
        let destinations = destinations
            .iter()
            .map(|spec| NetworkId::parse(spec))
            .collect::<Result<Vec<_>, _>>()
            .map_err(js_error)?;
        Ok(RouteSearch {
            search: routing::RouteSearch::new(
                announcements,
                from,
                &destinations,
                msat(amount_msat)?,
            ),
        })
    }

    /// The next best route as a JSON `FoundRoute`, or `undefined` once
    /// there is none left (see [`RouteSearch::none_left`]).
    #[wasm_bindgen(unchecked_return_type = "string | undefined")]
    pub fn next(&mut self) -> Result<JsValue, JsValue> {
        #[derive(Serialize)]
        struct Found {
            network: NetworkId,
            hops: Vec<RouteAnnouncement>,
        }
        match self.search.next() {
            Some((network, hops)) => Ok(JsValue::from_str(&to_json(&Found { network, hops })?)),
            None => Ok(JsValue::UNDEFINED),
        }
    }

    /// Leave out the hop of `node_pubkey` from `from` to `to`.
    #[wasm_bindgen(js_name = skipHop)]
    pub fn skip_hop(&mut self, node_pubkey: &str, from: &str, to: &str) -> Result<(), JsValue> {
        self.search.skip_hop(HopId {
            node_pubkey: node_pubkey.parse::<XOnlyPubKey>().map_err(js_error)?,
            from: NetworkId::parse(from).map_err(js_error)?,
            to: NetworkId::parse(to).map_err(js_error)?,
        });
        Ok(())
    }

    /// Leave out every hop of the router `node_pubkey`.
    #[wasm_bindgen(js_name = skipRouter)]
    pub fn skip_router(&mut self, node_pubkey: &str) -> Result<(), JsValue> {
        self.search
            .skip_router(node_pubkey.parse::<XOnlyPubKey>().map_err(js_error)?);
        Ok(())
    }

    /// Why no route is left, once [`RouteSearch::next`] ran out.
    #[wasm_bindgen(js_name = noneLeft)]
    pub fn none_left(&self) -> String {
        self.search.none_left()
    }
}

/// An iroh endpoint. In browsers it reaches peers through relays only.
#[wasm_bindgen]
pub struct CassisEndpoint {
    endpoint: Endpoint,
}

#[wasm_bindgen]
impl CassisEndpoint {
    /// Bind an endpoint. With a 32-byte `secret` it has that stable
    /// identity, else a fresh one. `accept` lists the ALPNs peers may
    /// open connections with (see [`hopAlpn`] and [`orderAlpn`]), served
    /// by [`CassisEndpoint::serve`]; without, the endpoint only dials.
    #[wasm_bindgen(unchecked_return_type = "Promise<CassisEndpoint>")]
    pub fn bind(secret: Option<Vec<u8>>, accept: Option<Vec<String>>) -> js_sys::Promise {
        future_to_promise(async move {
            let mut builder = Endpoint::builder(presets::N0);
            if let Some(secret) = secret {
                let secret: [u8; 32] = secret
                    .try_into()
                    .map_err(|_| js_error("endpoint secret must be 32 bytes"))?;
                builder = builder.secret_key(SecretKey::from(secret));
            }
            let accept = accept.unwrap_or_default();
            if !accept.is_empty() {
                builder = builder.alpns(accept.into_iter().map(String::into_bytes).collect());
            }
            let endpoint = builder
                .bind()
                .await
                .map_err(|e| js_error(format!("bind iroh endpoint: {e}")))?;
            Ok(CassisEndpoint { endpoint }.into())
        })
    }

    /// This endpoint's id (its public key, hex).
    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.endpoint.id().to_string()
    }

    /// Sign an invoice (JSON) as its payee, this endpoint: its
    /// `iroh_peer_id` must be this endpoint, or the invoice must come
    /// from a gateway that issued it for this endpoint as `payee`. Sets
    /// `payee`; returns it signed.
    #[wasm_bindgen(js_name = signInvoice, unchecked_return_type = "string")]
    pub fn sign_invoice(&self, json: &str) -> Result<String, JsValue> {
        let mut invoice: Invoice =
            serde_json::from_str(json).map_err(|e| js_error(format!("invalid invoice: {e}")))?;
        invoice
            .sign_as_payee(&self.endpoint.secret_key().to_bytes())
            .map_err(js_error)?;
        to_json(&invoice)
    }

    /// The relay peers can reach this endpoint through, once known
    /// (waits up to 10s), or `undefined`.
    #[wasm_bindgen(js_name = homeRelay, unchecked_return_type = "Promise<string | undefined>")]
    pub fn home_relay(&self) -> js_sys::Promise {
        let endpoint = self.endpoint.clone();
        future_to_promise(async move {
            if timeout(Duration::from_secs(10), endpoint.online())
                .await
                .is_err()
            {
                return Ok(JsValue::UNDEFINED);
            }
            Ok(endpoint
                .addr()
                .relay_urls()
                .next()
                .map(|url| JsValue::from_str(&url.to_string()))
                .unwrap_or(JsValue::UNDEFINED))
        })
    }

    /// Send one `cassis-hop` request (JSON of a `Request`) to `peer` and
    /// return its JSON `Response`. Both are checked against the
    /// `cassis-core` types.
    #[wasm_bindgen(js_name = hopRequest, unchecked_return_type = "Promise<string>")]
    pub fn hop_request(
        &self,
        peer: String,
        relay: Option<String>,
        request: String,
    ) -> js_sys::Promise {
        let endpoint = self.endpoint.clone();
        future_to_promise(async move {
            let request: Request = serde_json::from_str(&request)
                .map_err(|e| js_error(format!("invalid request: {e}")))?;
            let response = hop_request(&endpoint, &peer, relay.as_deref(), &request)
                .await
                .map_err(js_error)?;
            Ok(JsValue::from_str(&to_json(&response)?))
        })
    }

    /// Answer the connections peers open, until the endpoint closes:
    /// `cassis-hop` requests with `hop` and Cassis Order Protocol flows
    /// with `order`. Each request is checked against `Request` before
    /// `hop` sees it, and its answer against `Response`; a handler that
    /// throws or answers garbage sends `Response::Error`.
    pub fn serve(
        &self,
        #[wasm_bindgen(unchecked_param_type = "HopHandler | undefined")] hop: Option<
            js_sys::Function,
        >,
        #[wasm_bindgen(unchecked_param_type = "OrderHandler | undefined")] order: Option<
            js_sys::Function,
        >,
    ) {
        let endpoint = self.endpoint.clone();
        let hop = hop.map(Rc::new);
        let order = order.map(Rc::new);
        spawn_local(async move {
            while let Some(incoming) = endpoint.accept().await {
                let (hop, order) = (hop.clone(), order.clone());
                spawn_local(async move {
                    let Ok(connection) = incoming.await else {
                        return;
                    };
                    let alpn = connection.alpn().to_vec();
                    if alpn == cassis_core::protocol::ALPN
                        && let Some(hop) = hop
                    {
                        let _ = answer_hop(connection, &hop).await;
                    } else if alpn == ORDER_ALPN
                        && let Some(order) = order
                    {
                        let _ = accept_order(connection, &order).await;
                    } else {
                        connection.close(1u32.into(), b"unsupported protocol");
                    }
                });
            }
        });
    }

    /// Open a Cassis Order Protocol flow: dial `peer` (through `relay`
    /// when given) and open the flow's stream. The client's first line is
    /// its `hello`.
    #[wasm_bindgen(js_name = openOrder, unchecked_return_type = "Promise<OrderStream>")]
    pub fn open_order(&self, peer: String, relay: Option<String>) -> js_sys::Promise {
        let endpoint = self.endpoint.clone();
        future_to_promise(async move {
            let connection = connect(&endpoint, &peer, relay.as_deref(), ORDER_ALPN)
                .await
                .map_err(js_error)?;
            let (send, recv) = connection
                .open_bi()
                .await
                .map_err(|e| js_error(format!("open stream: {e}")))?;
            Ok(OrderStream::new(connection, send, recv).into())
        })
    }

    /// Close the endpoint: connections drop and peers can no longer
    /// reach it.
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn close(&self) -> js_sys::Promise {
        let endpoint = self.endpoint.clone();
        future_to_promise(async move {
            endpoint.close().await;
            Ok(JsValue::UNDEFINED)
        })
    }
}

async fn connect(
    endpoint: &Endpoint,
    peer: &str,
    relay: Option<&str>,
    alpn: &[u8],
) -> Result<Connection, String> {
    timeout(
        CONNECT_TIMEOUT,
        endpoint.connect(endpoint_addr(peer, relay)?, alpn),
    )
    .await
    .map_err(|_| format!("connect to {peer} timed out"))?
    .map_err(|e| format!("connect to {peer}: {e:#}"))
}

/// One request per connection and stream, as the native transport does.
async fn hop_request(
    endpoint: &Endpoint,
    peer: &str,
    relay: Option<&str>,
    request: &Request,
) -> Result<Response, String> {
    let connection = connect(endpoint, peer, relay, cassis_core::protocol::ALPN).await?;
    let (mut send, mut receive) = connection
        .open_bi()
        .await
        .map_err(|e| format!("open stream: {e}"))?;
    let bytes = serde_json::to_vec(request).map_err(|e| format!("encode request: {e}"))?;
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("send request: {e}"))?;
    let _ = send.finish();
    let reply = timeout(RESPONSE_TIMEOUT, receive.read_to_end(MAX_MESSAGE_BYTES))
        .await
        .map_err(|_| format!("no response from {peer} in time"))?
        .map_err(|e| format!("read response: {e}"))?;
    connection.close(0u32.into(), b"done");
    serde_json::from_slice(&reply).map_err(|e| format!("decode response: {e}"))
}

async fn answer_hop(connection: Connection, handler: &js_sys::Function) -> Result<(), String> {
    let peer = connection.remote_id().to_string();
    let (mut send, mut receive) = timeout(CONNECT_TIMEOUT, connection.accept_bi())
        .await
        .map_err(|_| "no stream opened".to_string())?
        .map_err(|e| format!("accept stream: {e}"))?;
    let bytes = timeout(CONNECT_TIMEOUT, receive.read_to_end(MAX_MESSAGE_BYTES))
        .await
        .map_err(|_| "request not received in time".to_string())?
        .map_err(|e| format!("read request: {e}"))?;
    let response = match serde_json::from_slice::<Request>(&bytes) {
        Ok(request) => call_handler(handler, &request, &peer)
            .await
            .unwrap_or_else(Response::Error),
        Err(error) => Response::Error(format!("malformed request: {error}")),
    };
    let bytes = serde_json::to_vec(&response).map_err(|e| format!("encode response: {e}"))?;
    send.write_all(&bytes)
        .await
        .map_err(|e| format!("send response: {e}"))?;
    let _ = send.finish();
    // Dropping the connection before the peer read everything would
    // reset the stream; wait for it to close its side.
    connection.closed().await;
    Ok(())
}

async fn accept_order(connection: Connection, handler: &js_sys::Function) -> Result<(), String> {
    let (send, recv) = timeout(CONNECT_TIMEOUT, connection.accept_bi())
        .await
        .map_err(|_| "no stream opened".to_string())?
        .map_err(|e| format!("accept stream: {e}"))?;
    let stream = OrderStream::new(connection, send, recv);
    handler
        .call1(&JsValue::NULL, &stream.into())
        .map_err(describe)?;
    Ok(())
}

async fn call_handler(
    handler: &js_sys::Function,
    request: &Request,
    peer: &str,
) -> Result<Response, String> {
    let json = serde_json::to_string(request).map_err(|e| e.to_string())?;
    let promise = handler
        .call2(
            &JsValue::NULL,
            &JsValue::from_str(&json),
            &JsValue::from_str(peer),
        )
        .map_err(describe)?;
    let answer = wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&promise))
        .await
        .map_err(describe)?;
    let answer = answer
        .as_string()
        .ok_or("handler did not answer with a string")?;
    serde_json::from_str(&answer).map_err(|e| format!("handler answered an invalid response: {e}"))
}

fn describe(error: JsValue) -> String {
    error
        .dyn_ref::<js_sys::Error>()
        .map(|error| String::from(error.message()))
        .or_else(|| error.as_string())
        .unwrap_or_else(|| "handler failed".into())
}

/// Checks that `line` is one hypereffect message, `<tag> <json object>`,
/// and returns it without its line feed.
fn message_line(line: &str) -> Result<&str, String> {
    let line = line.strip_suffix('\n').unwrap_or(line);
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.contains('\n') {
        return Err("a message must fit on one line".into());
    }
    let (tag, body) = line
        .split_once(' ')
        .ok_or("a message is a tag and a JSON object")?;
    if tag.is_empty() || !tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return Err(format!("invalid message tag {tag:?}"));
    }
    serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(body)
        .map_err(|e| format!("the body of {tag} must be a JSON object: {e}"))?;
    Ok(line)
}

/// One Cassis Order Protocol flow: newline-delimited hypereffect
/// messages both ways on a single stream. The same type serves both
/// sides: the wallet as a client of a merchant, and its payment portal
/// as a server.
#[wasm_bindgen]
pub struct OrderStream {
    connection: Connection,
    send: Rc<Mutex<SendStream>>,
    recv: Rc<Mutex<LineReader>>,
}

impl OrderStream {
    fn new(connection: Connection, send: SendStream, recv: RecvStream) -> Self {
        Self {
            connection,
            send: Rc::new(Mutex::new(send)),
            recv: Rc::new(Mutex::new(LineReader::new(recv))),
        }
    }

    fn clone_handles(&self) -> OrderStream {
        OrderStream {
            connection: self.connection.clone(),
            send: self.send.clone(),
            recv: self.recv.clone(),
        }
    }
}

#[wasm_bindgen]
impl OrderStream {
    /// The other side's endpoint id, authenticated by iroh.
    #[wasm_bindgen(getter)]
    pub fn peer(&self) -> String {
        self.connection.remote_id().to_string()
    }

    /// Send one message, `<tag> <json object>`, with or without its line
    /// feed.
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn send(&self, line: String) -> js_sys::Promise {
        let send = self.send.clone();
        future_to_promise(async move {
            let line = message_line(&line).map_err(js_error)?;
            let mut send = send.lock().await;
            send.write_all(line.as_bytes())
                .await
                .map_err(|e| js_error(format!("send: {e}")))?;
            send.write_all(b"\n")
                .await
                .map_err(|e| js_error(format!("send: {e}")))?;
            Ok(JsValue::UNDEFINED)
        })
    }

    /// The next message from the other side, or `undefined` once it
    /// finished the stream or closed the connection.
    #[wasm_bindgen(unchecked_return_type = "Promise<string | undefined>")]
    pub fn next(&self) -> js_sys::Promise {
        let recv = self.recv.clone();
        future_to_promise(async move {
            let line = recv.lock().await.next_line().await.map_err(js_error)?;
            Ok(line
                .map(|line| JsValue::from_str(&line))
                .unwrap_or(JsValue::UNDEFINED))
        })
    }

    /// End the flow once the other side has read what was sent (a
    /// `close` message, say), or after a few seconds.
    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn finish(&self) -> js_sys::Promise {
        let stream = self.clone_handles();
        future_to_promise(async move {
            let _ = stream.send.lock().await.finish();
            let _ = timeout(LINGER, stream.connection.closed()).await;
            stream.connection.close(0u32.into(), b"done");
            Ok(JsValue::UNDEFINED)
        })
    }

    /// End the flow now.
    pub fn close(&self) {
        self.connection.close(0u32.into(), b"done");
    }
}

/// Splits a receive stream into lines, skipping blank ones.
struct LineReader {
    recv: RecvStream,
    buffer: Vec<u8>,
    finished: bool,
}

impl LineReader {
    fn new(recv: RecvStream) -> Self {
        Self {
            recv,
            buffer: Vec::new(),
            finished: false,
        }
    }

    async fn next_line(&mut self) -> Result<Option<String>, String> {
        loop {
            if let Some(end) = self.buffer.iter().position(|&byte| byte == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=end).collect();
                let line = String::from_utf8(line).map_err(|_| "line is not UTF-8")?;
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                return Ok(Some(line.to_string()));
            }
            if self.finished {
                let rest = std::mem::take(&mut self.buffer);
                let rest = String::from_utf8(rest).map_err(|_| "line is not UTF-8")?;
                let rest = rest.trim();
                return Ok((!rest.is_empty()).then(|| rest.to_string()));
            }
            if self.buffer.len() > MAX_LINE_BYTES {
                return Err("message too long".into());
            }
            let mut chunk = [0u8; 16 * 1024];
            match self.recv.read(&mut chunk).await {
                Ok(Some(read)) => self.buffer.extend_from_slice(&chunk[..read]),
                Ok(None) => self.finished = true,
                // A closed connection ends the flow like a finished stream.
                Err(_) if !self.buffer.is_empty() => self.finished = true,
                Err(_) => return Ok(None),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_lines_are_tagged_objects() {
        assert_eq!(
            message_line("hello {\"session\":\"x\"}\n"),
            Ok("hello {\"session\":\"x\"}")
        );
        assert_eq!(message_line("invoice {}"), Ok("invoice {}"));
        assert!(message_line("{\"session\":\"x\"}").is_err());
        assert!(message_line("hello [1]").is_err());
        assert!(message_line("hello {}\nevil {}").is_err());
        assert!(message_line(" {}").is_err());
        assert!(message_line("he llo {}").is_err());
    }
}
