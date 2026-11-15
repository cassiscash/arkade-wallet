#!/usr/bin/env bash
# Rebuild vendor/cassis-wasm from the cassis repository: the iroh transport
# and wire types the Cassis payer, payee and Order Protocol client use.
#
#   CASSIS_DIR=../cassis scripts/build-cassis-wasm.sh
#
# Needs the wasm32-unknown-unknown rust target, clang with a wasm32 backend
# (secp256k1-sys compiles C) and a wasm-bindgen CLI matching the crate's
# pinned wasm-bindgen version.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cassis="$(cd "${CASSIS_DIR:-$root/../cassis}" && pwd)"
out="$root/vendor/cassis-wasm"

# From inside the cassis repository, so its .cargo/config.toml applies.
(cd "$cassis" && cargo build \
  -p cassis-wasm \
  --target wasm32-unknown-unknown \
  --profile wasm-release \
  --config 'profile.wasm-release.inherits="release"' \
  --config 'profile.wasm-release.opt-level="s"' \
  --config 'profile.wasm-release.lto=true' \
  --config 'profile.wasm-release.codegen-units=1' \
  --config 'profile.wasm-release.strip=true' \
  --config 'profile.wasm-release.panic="abort"')

rm -rf "$out"
wasm-bindgen --target web --out-dir "$out" \
  "$cassis/target/wasm32-unknown-unknown/wasm-release/cassis_wasm.wasm"
if command -v wasm-opt >/dev/null; then
  wasm-opt -Os --enable-bulk-memory --enable-nontrapping-float-to-int \
    -o "$out/cassis_wasm_bg.wasm" "$out/cassis_wasm_bg.wasm"
fi
git -C "$cassis" rev-parse HEAD > "$out/COMMIT"
if ! git -C "$cassis" diff --quiet HEAD -- cassis-core cassis-wasm; then
  echo "dirty" >> "$out/COMMIT"
fi
echo "built $out from $(head -1 "$out/COMMIT")"
