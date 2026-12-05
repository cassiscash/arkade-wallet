# Cassis payments and the Cassis Order Protocol

The wallet pays and receives [Cassis](https://github.com/cassiscash/cassis) invoices (protocol and HTLCs of the
`v0.7.0` release) and speaks the [Cassis Order Protocol](https://github.com/cassiscash/cassis_order_protocol)
(COP v1.0) both ways:

- **Pay**: a Cassis invoice is paid from the wallet's Arkade balance, directly when it accepts the wallet's own
  operator, else over routers announced on nostr to any network it accepts (Liquid, Lightning, Cashu, …).
  Direct, gateway and delegated invoices are all paid alike: PREPARE_PAYEE and COMMIT go to the endpoint the
  invoice names.
- **Order**: a `cop://` URI (scanned, pasted, a `#cop://…` link to the wallet, or a web address that publishes
  one with `<link rel="cassis-order">`) opens the merchant's order page, which the wallet draws with its own
  widgets, and the wallet's own payment screen for the invoices the merchant sends and the money it offers
  (`invoicerequest`).
- **Receive**: "Cassis link" in the receive screen's other formats shows a `cop://` link to the wallet's own payment
  portal, a COP server it runs while it is open. With an amount set, the link carries it (`#amount=<sats>`) and the
  portal sends the invoice for it as soon as a payer connects; without one, the payer gets a page with an amount
  field. Every flow is marked `single_use`, so a payer's wallet that scans the link again returns to its own flow,
  but any number of payers can use the same link. Payers on any network reach it over routers.
- **Contacts**: a `cop://` URI can be saved as a contact, and sending to it opens the order. Once an order is opened and
  its metadata arrives (or it is paid), its merchant is suggested on the Contacts page with the name and icon of
  that metadata, unless its URI is `single_use`; nothing needs to be paid or invoiced. A suggestion only shows inline (`data:`) icons; a saved contact also loads an `https:` one.
  Transactions made in its orders (locks, refunds, claims) show in the contact's recent payments.

It is the browser counterpart of [caskade](https://github.com/andunieee/caskade), and follows it closely.

## Layout

| Where                             | What                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cassis-wasm/`                    | Rust crate on `cassis-core` at `6ceb805`: the iroh transport (`cassis-hop` both ways, COP streams both ways), invoice parsing and signing, route search/plan. |
| `vendor/cassis-wasm/`             | Its wasm-bindgen output, built by `scripts/build-cassis-wasm.sh`; `SOURCE` says from what.                                                                    |
| `src/lib/cassis/arkade.ts`        | VHTLCs exactly as `cassis-arkade` v0.7.0 builds them; verify, claim and refund through the SDK.                                                               |
| `src/lib/cassis/routes.ts`        | `RouteFinder`: the direct route, then routes over the routers announced on nostr, best first by fees and wait.                                                |
| `src/lib/cassis/payer.ts`         | Pay over a route: PREPARE every hop and PREPARE_PAYEE, journal, fund, EXECUTE the hops, COMMIT, SETTLE; DISCARD when an attempt aborts.                       |
| `src/lib/cassis/invoice.ts`       | Stateless invoices: the terms ride in the metadata, the preimage is an HMAC of it (caskade's layout).                                                         |
| `src/lib/cassis/payee.ts`         | Issue invoices, answer PREPARE_PAYEE and COMMIT by verifying and claiming the VHTLC.                                                                          |
| `src/lib/cassis/settle.ts`        | Learn how locked payments ended; refund expired ones.                                                                                                         |
| `src/lib/cassis/cop/`             | COP URIs, web address resolution, the client session on `hypereffect/client`.                                                                                 |
| `src/lib/cassis/portal.ts`        | The wallet's payment portal, a COP server.                                                                                                                    |
| `src/lib/cassis/store.ts`         | Payments, order flows (with their last screen), merchants, routing relays.                                                                                    |
| `src/providers/cassis.tsx`        | Wiring: endpoints, settlement loop, retries around failing hops.                                                                                              |
| `src/screens/Wallet/Cassis/`      | Order screen (`Hyper` draws the hypereffect page), payment sheet.                                                                                             |
| `src/screens/Settings/Cassis.tsx` | The nostr relays routes are read from.                                                                                                                        |

## Why a wallet-side wasm crate

`cassis-wasm` at v0.7.0 frames COP as bare JSON objects, while COP v1.0 streams hypereffect lines
(`<tag> <json>`), and it cannot serve COP, which the payment portal needs. The crate here starts from it and adds
both, plus the route search and plan of `cassis-core` (`fetchAnnouncements`, `RouteSearch`, `planRoute`), so the
TypeScript side never reimplements fee and timelock planning. Everything crossing the boundary is checked
against the `cassis-core` types.

## Keys

Cassis secrets come from a 64-byte seed derived when the wallet unlocks and held in memory until it locks: the
BIP39 seed of the wallet's mnemonic (passkey wallets derive one), or `HMAC-SHA512("arkade-wallet/cassis-seed",
privateKey)` for a bare key. From it, as `cassis-core`'s `NodeKeys`, and never an ephemeral key:

- `HMAC-SHA512(seed, "cassis/receiver")[..32]`: the receiver key. Every invoice of the wallet names it, and `cop://`
  links serve from it, so printed links keep working;
- `HMAC-SHA512(seed, "cassis/peer-derived" || peer)[..32]`, `peer` being the other side's 32 key bytes: the key the
  wallet talks to that peer from. Order flows to a merchant, and payment requests to each router and payee, go out
  from it; it only dials;
- `SHA-256("arkade-wallet/cassis-invoice-preimage" || seed)`: the key of every invoice preimage.

A wallet restored from the same 12 words has the same Cassis identity as in caskade, creme, praline and fedcash.
The VHTLC sender (payer) and
receiver (payee) key is the wallet's own x-only key, so refunds and claims land in its normal balance.

## Safety and privacy choices

- Each peer the wallet talks to sees it under its own stable key: a merchant knows a returning customer, and a
  router the payments it carried, but two peers cannot tell they deal with the same wallet. Whoever the wallet
  gives an invoice (a merchant refunding, say) learns its receiver key. The endpoints come up once first needed (and
  on every unlock once the wallet asked to be paid), in one tab at a time (a Web Lock): another tab paying or
  ordering is told to close it.
- Every hop and the payee are asked before anything is funded; a PREPARE refused at a hop is retried around that
  router, up to three routes. Once the first HTLC is funded the payment is journaled and never retried under the
  same hash: its HTLCs stay claimable with the preimage, so paying again could pay twice.
- The first HTLC is funded only from coins whose batch outlives it by the operator's sweep margin (3 hours, 20
  minutes on mutinynet and regtest), as `cassis-arkade` requires. Receivers check the same margin.
- If nobody claims a funded payment, the settlement loop refunds every output at its VHTLC after expiry; the
  operator holds the refund against the chain's median time past, so it keeps retrying until that has passed.
- Invoices carry their terms in their metadata, keyed into the preimage, so the wallet keeps no secret per invoice
  and a payer cannot change the terms.
- The payment screen shows amount, payee and expiry from the invoice alone. Order pages render inside a frame,
  never with the wallet's main button style; remote images stay off until the payer turns them on; links a page
  asks to open need confirming. `.onion` relays are refused: the browser cannot reach them through Tor.
- A transaction made in an order (a payment's lock or refund, or a claim) links to that order from the transaction
  page, which reopens it with its saved `session`.
- Order `session`s carry 128 bits of randomness and live in localStorage, which a wallet reset clears. A
  `single_use` URI scanned again resumes its flow (`force_resume`); a server that forgot it answers
  `session_not_found`, and the wallet still shows the last screen it saved.
- The payee and portal only answer while the app is open: the receive screen says so. The link is made, and the
  portal brought up, only once its format is picked, so opening the receive screen loads nothing.
- The CSP allows `'wasm-unsafe-eval'` so the bindings can compile. It enables WebAssembly compilation only, not
  `eval()`.
- A browser can only read web pages that allow it (CORS), so resolving a web address may fail where a native
  wallet succeeds; the order's QR code always works.

## Rebuilding the wasm bindings

```bash
WASM_BINDGEN=/path/to/wasm-bindgen-0.2.130 scripts/build-cassis-wasm.sh
```

Needs the `wasm32-unknown-unknown` rust target, clang with a wasm32 backend and a `wasm-bindgen` CLI matching the
version the crate pins (`cargo install wasm-bindgen-cli --version 0.2.130`). `wasm-opt` (binaryen, e.g. the
`binaryen` npm package) is used when on `PATH`. The output is about 4.7MB (2.6MB gzipped) and only loads once a
Cassis flow starts or the wallet asked to be paid over Cassis.

## Tests

- `pnpm vitest run src/test/lib/cassis src/test/screens/wallet/cassis-hyper.test.tsx`. `arkade.test.ts` pins the
  golden VHTLC of `vhtlc_golden_vector` in `cassis-arkade`; `payments.test.ts` runs the real bindings in Node to
  pay a direct invoice and one on Liquid through a router, against fake peers.
- `cargo test` in `cassis-wasm/` (native target: `--target x86_64-unknown-linux-gnu`) checks COP line framing.
- To try against real peers: `cassis-wallet order-demo` (cassis v0.7.0) prints a `cop://` URI to paste into the
  send form; a router announcing a route from the wallet's operator pays invoices on other networks.
