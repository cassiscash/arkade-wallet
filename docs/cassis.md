# Cassis payments and the Cassis Order Protocol

The wallet pays and receives [Cassis](../../cassis) invoices on its own Arkade
operator, and is a client of the Cassis Order Protocol (COP): it scans a
`cop:` QR code, draws the merchant's order page with its own components, and
shows its own payment screen for the invoices and offers the merchant sends.

There is no routing: the wallet only pays invoices that accept its own
operator, and its invoices are only payable there.

## Layout

| Where                          | What                                                                                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vendor/cassis-wasm/`          | wasm bindings built from `cassis/cassis-wasm`: the iroh transport (`cassis-hop` requests and serving, `cassis-order` streams) and the wire types, checked by `cassis-core`. |
| `src/lib/cassis/arkade.ts`     | VHTLCs exactly as `cassis-arkade` builds them, claim and refund through the SDK.                                                                                              |
| `src/lib/cassis/payer.ts`      | Pay an invoice: journal, fund the VHTLC, COMMIT until the payee answers with the preimage.                                                                                    |
| `src/lib/cassis/payee.ts`      | Issue invoices, answer COMMIT by verifying and claiming the VHTLC.                                                                                                            |
| `src/lib/cassis/settle.ts`     | Learn how funded payments ended; refund expired ones.                                                                                                                         |
| `src/lib/cassis/cop/`          | COP URIs, session state, data binding and catalog functions.                                                                                                                  |
| `src/providers/cassis.tsx`     | Wiring: endpoints, settlement loop, the context screens use.                                                                                                                  |
| `src/screens/Wallet/Order/`    | The order screen: surfaces, payment sheet, offer sheet.                                                                                                                       |
| `src/screens/Settings/Orders.tsx` | Past order flows, to reopen them.                                                                                                                                          |

A `cop:` URI reaches the order screen from the send form's recipient field (or
scanner), or from a `#cop:...` link to the wallet.

## Keys

The wallet holds a mnemonic or a bare private key, so Cassis secrets derive
from whichever key it has: each is `sha256(tag || sig)`, where `sig` is a
BIP-340 signature with `aux_rand = 0` over `sha256(tag)` (`signSchnorrDeterministic`).
Nothing is stored; the raw key is never read.

- `arkade-wallet/cassis/v1/iroh`: the payee's iroh endpoint key. Invoices name it.
- `arkade-wallet/cassis/v1/preimage/<nonce>`: an invoice's preimage; only the
  random nonce is stored with the invoice.

The VHTLC sender (payer) and receiver (payee) key is the wallet's own x-only
key, so refunds and claims land in its normal balance.

## Privacy and safety choices

- Order flows and COMMITs go out from an **ephemeral** iroh endpoint, a new one
  per unlock, so merchants cannot link a wallet's orders. Only the payee
  endpoint, up while an invoice of this wallet can still be paid and in one tab
  at a time (Web Lock), has a stable identity.
- A payment is journaled before it is funded. If the payee never claims, the
  settlement loop refunds it after the HTLC's expiry (payee margin plus a
  minute; 21 minutes on Arkade).
- The payee only answers COMMIT while the app is open: the order screen says so
  when it sends an invoice for an offer.
- The payment screen shows amount, payee and expiry from the invoice alone; the
  merchant's memo is labelled as such. Surfaces render inside a frame and never
  use the wallet's main button style.
- Remote media (images, video, audio) stays off until the payer turns it on.
  `.onion` relays are refused: the browser cannot reach them through Tor.
- `(claim, id)` order ids carry 128 bits of randomness and live in
  localStorage, which a wallet reset clears.
- The CSP allows `'wasm-unsafe-eval'` so the bindings can compile. It enables
  WebAssembly compilation only, not `eval()`.

## Rebuilding the wasm bindings

```bash
CASSIS_DIR=../cassis scripts/build-cassis-wasm.sh
```

Needs the `wasm32-unknown-unknown` rust target, clang with a wasm32 backend and
a `wasm-bindgen` CLI matching the version `cassis-wasm` pins. The commit it was
built from is in `vendor/cassis-wasm/COMMIT`. The output is about 3.4MB
(1.3MB gzipped) and only loads once a Cassis flow starts.

## Tests

- Unit: `pnpm vitest run src/test/lib/cassis`. `arkade.test.ts` pins the same
  golden VHTLC as `vhtlc_golden_vector` in `cassis-arkade`.
- End to end, against a real cassis node on a regtest operator, over the public
  iroh relays:

  ```bash
  CASSIS_DIR=../cassis scripts/cassis-e2e/run.sh
  ```

  Starts `cassis-wallet-env` (bitcoind, Esplora and arkd from the cassis
  playground) and a merchant running `cassis-cli order-demo`. Then it orders,
  pays the merchant's invoice and asks for a refund, which the wallet receives
  as a payee. Needs `bitcoind` and the playground's `arkd-light` build.

To try the order screen by hand against any operator, run
`cassis-cli order-demo` on a node with that operator enabled, and paste the
`cop:` URI it prints into the send form.
