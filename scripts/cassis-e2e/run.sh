#!/usr/bin/env bash
# End-to-end test of the wallet's Cassis payer, payee and Order Protocol
# client against a real cassis node, on a regtest Arkade operator:
#
#   CASSIS_DIR=../cassis scripts/cassis-e2e/run.sh
#
# Starts `cassis-wallet-env` (bitcoind, Esplora and arkd, see the cassis
# playground; needs bitcoind and the arkd-light build), funds a merchant
# node from it, serves `cassis-cli order-demo`, then runs order.e2e.ts.
# Order flows and COMMITs travel through the public iroh relays, so this
# needs internet access.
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
json() { node -e "process.stdout.write(String(JSON.parse(process.argv[1])$2))" "$1"; }

(cd "$cassis" && cargo build -p cassis-cli -p cassis-playground --bin cassis-cli --bin cassis-wallet-env)
cli="$cassis/target/debug/cassis-cli"

"$cassis/target/debug/cassis-wallet-env" --note-sats 100000 --note-sats 100000 >"$work/env.log" 2>&1 &
pids+=($!)
env_json="$(wait_for_line "$work/env.log" '^\{' 'the regtest operator')"
network="$(json "$env_json" .network)"
export CASSIS_E2E_OPERATOR="$(json "$env_json" .operator)"
export CASSIS_E2E_ESPLORA="$(json "$env_json" .esplora)"
export CASSIS_E2E_NOTE="$(json "$env_json" '.notes[0]')"
echo "operator $CASSIS_E2E_OPERATOR ($network)"

export CASSIS_HOME="$work/merchant" CASSIS_ESPLORA_URL="$CASSIS_E2E_ESPLORA"
"$cli" enable "$network"
"$cli" arkade --network "$network" redeem-note "$(json "$env_json" '.notes[1]')"
"$cli" order-demo --name 'Cassis E2E Coffee' >"$work/merchant.log" 2>&1 &
pids+=($!)
export CASSIS_E2E_COP="$(wait_for_line "$work/merchant.log" '^cop:' 'the merchant')"
echo "merchant $CASSIS_E2E_COP"

cd "$root"
# The SDK follows batches over server-sent events.
NODE_OPTIONS="${NODE_OPTIONS:-} --experimental-eventsource" npx vitest run --config scripts/cassis-e2e/vitest.config.ts
