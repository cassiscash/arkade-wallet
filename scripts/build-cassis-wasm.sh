#!/usr/bin/env bash
# Rebuild vendor/cassis-wasm from the cassis-wasm crate (the iroh transport,
# wire types and route finding the Cassis payer, payee and Order Protocol code
# use), on the cassis-core revision its Cargo.toml names.
#
# Needs the wasm32-unknown-unknown rust target, clang with a wasm32 backend
# (secp256k1-sys compiles C) and a wasm-bindgen CLI matching the crate's pinned
# wasm-bindgen version (0.2.130). `wasm-opt` (binaryen) is used when present.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
crate="$root/cassis-wasm"
out="$root/vendor/cassis-wasm"
bindgen="${WASM_BINDGEN:-wasm-bindgen}"

want="$(sed -n 's/^wasm-bindgen = "=\(.*\)"$/\1/p' "$crate/Cargo.toml")"
have="$("$bindgen" --version | awk '{print $2}')"
if [ "$want" != "$have" ]; then
  echo "wasm-bindgen $have does not match the crate's $want; set WASM_BINDGEN" >&2
  exit 1
fi

# From inside the crate, so its .cargo/config.toml applies.
(cd "$crate" && cargo build --release --target wasm32-unknown-unknown)

rm -rf "$out"
"$bindgen" --target web --out-dir "$out" \
  "$crate/target/wasm32-unknown-unknown/release/cassis_wasm.wasm"
if command -v wasm-opt >/dev/null; then
  wasm-opt -Os --strip-debug --strip-producers \
    -o "$out/cassis_wasm_bg.wasm" "$out/cassis_wasm_bg.wasm"
fi
{
  git -C "$root" rev-parse HEAD
  sed -n 's/^cassis-core = .*\(tag\|rev\) = "\([^"]*\)".*/cassis-core \2/p' "$crate/Cargo.toml"
  if ! git -C "$root" diff --quiet HEAD -- cassis-wasm; then echo "dirty"; fi
} > "$out/SOURCE"
echo "built $out"
