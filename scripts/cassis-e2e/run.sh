#!/usr/bin/env bash
# End-to-end test of the wallet's Cassis payer, payee and Order Protocol
# client against a real cassis node, over iroh relays.
#
#   CASSIS_DIR=../cassis \
#   CASSIS_E2E_OPERATOR=http://127.0.0.1:7070 \
#   CASSIS_E2E_ESPLORA=https://mutinynet.com/api \
#   CASSIS_E2E_NOTE=arknote... \
#   scripts/cassis-e2e/run.sh
#
# Needs a funded Arkade operator and an arknote from it. The cassis live
# environment provides both:
#
#   ../cassis/scripts/live/arkd.sh start
#   ../cassis/scripts/live/arkd.sh note 100000
#
# Set CASSIS_E2E_COP to an already running merchant's `cop:` URI to skip
# starting `cassis-wallet order-demo`. Order flows and COMMITs travel
# through the public iroh relays, so this needs internet access.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
cassis="$(cd "${CASSIS_DIR:-$root/../cassis}" && pwd)"
work="$(mktemp -d)"
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap cleanup EXIT

wait_for_line() { # file pattern what
  for _ in $(seq 1 600); do
    if line="$(grep -m1 -E "$2" "$1" 2>/dev/null)"; then
      echo "$line"
      return 0
    fi
    sleep 0.5
  done
  echo "timed out waiting for $3; log: $1" >&2
  tail -20 "$1" >&2
  return 1
}

(cd "$cassis" && cargo build -p cassis-wallet --bin cassis-wallet)
cli="$cassis/target/debug/cassis-wallet"

: "${CASSIS_E2E_OPERATOR:?set CASSIS_E2E_OPERATOR (the Arkade operator URL)}"
: "${CASSIS_E2E_ESPLORA:?set CASSIS_E2E_ESPLORA (the chain API URL)}"

if [ -z "${CASSIS_E2E_COP:-}" ]; then
  : "${CASSIS_E2E_NOTE:?set CASSIS_E2E_NOTE (an arknote funding the merchant) or CASSIS_E2E_COP}"
  network="${CASSIS_E2E_NETWORK:-$(node -e '
    const url = new URL(process.argv[1])
    process.stdout.write(
      url.protocol === "https:" && url.hostname === "arkade.computer"
        ? "arkade"
        : url.protocol === "https:" && url.hostname === "mutinynet.arkade.sh"
          ? "arkade::mutinynet"
          : `arkade::${url.host}`,
    )
  ' "$CASSIS_E2E_OPERATOR")}"

  export CASSIS_HOME="$work/merchant" CASSIS_ESPLORA_URL="$CASSIS_E2E_ESPLORA"
  "$cli" enable --esplora-url "$CASSIS_E2E_ESPLORA" "$network"
  "$cli" arkade --network "$network" redeem-note "$CASSIS_E2E_NOTE"
  "$cli" order-demo --name 'Cassis E2E Coffee' >"$work/merchant.log" 2>&1 &
  pids+=($!)
  export CASSIS_E2E_COP="$(wait_for_line "$work/merchant.log" '^cop:' 'the merchant')"
fi

export CASSIS_E2E_OPERATOR CASSIS_E2E_ESPLORA CASSIS_E2E_COP
echo "merchant $CASSIS_E2E_COP"
cd "$root"
# The SDK follows batches over server-sent events.
NODE_OPTIONS="${NODE_OPTIONS:-} --experimental-eventsource" npx vitest run --config scripts/cassis-e2e/vitest.config.ts
