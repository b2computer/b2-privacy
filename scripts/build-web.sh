#!/usr/bin/env bash
# Builds the browser side of the vault helper and the test page:
#   - vault-prover's library as WebAssembly (crate prover-wasm, wasm32-unknown-unknown)
#   - its JavaScript bindings with the pinned wasm-bindgen CLI, into web/src/wasm/
#   - the vault circuits' artifacts the page downloads, into web/public/circuits/
#   - the page itself (Vite), into web/dist/
# Needs scripts/build-vault.sh first (the circuit artifacts).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VAULT="${ROOT}/programs/vault"
WEB="${ROOT}/web"
WASM_BINDGEN_VERSION="0.2.130"
CIRCUITS=(deposit release vault_universal shield unshield)

log() { printf '[build-web] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

if [[ "$(wasm-bindgen --version 2>/dev/null)" != "wasm-bindgen ${WASM_BINDGEN_VERSION}" ]]; then
  log "installing wasm-bindgen-cli ${WASM_BINDGEN_VERSION}"
  cargo install wasm-bindgen-cli --version "$WASM_BINDGEN_VERSION" --locked
fi
rustup target list --installed | grep -qx wasm32-unknown-unknown || rustup target add wasm32-unknown-unknown

log "building vault-prover as WebAssembly"
(cd "$VAULT" && cargo build --release --target wasm32-unknown-unknown -p vault-prover-wasm)
rm -rf "${WEB}/src/wasm"
wasm-bindgen --target web --out-dir "${WEB}/src/wasm" "${VAULT}/target/wasm32-unknown-unknown/release/vault_prover_wasm.wasm"

log "copying the circuit artifacts"
rm -rf "${WEB}/public/circuits"
for circuit in "${CIRCUITS[@]}"; do
  from="${VAULT}/target/zk/vault-program/${circuit}"
  [[ -f "${from}/pk.bin" ]] || die "${from}/pk.bin is missing: run scripts/build-vault.sh first"
  mkdir -p "${WEB}/public/circuits/${circuit}"
  cp "${from}/circuit.xbc" "${from}/pk.bin" "${from}/vk.bin" "${WEB}/public/circuits/${circuit}/"
done

# The pool SDK's Poseidon (@lightprotocol/hasher.rs) loads its WebAssembly beside the bundle at run time.
hasher="$(cd "$ROOT" && node -e 'const { realpathSync } = require("node:fs"); const { join } = require("node:path"); console.log(join(realpathSync("node_modules/@heliuslabs/spr"), "..", "..", "@lightprotocol", "hasher.rs"))')"
rm -rf "${WEB}/public/assets"
mkdir -p "${WEB}/public/assets"
cp "${hasher}/dist/light_wasm_hasher_bg.wasm" "${hasher}/dist/hasher_wasm_simd_bg.wasm" "${WEB}/public/assets/"

log "building the test page"
(cd "$ROOT" && pnpm exec vite build --config web/vite.config.ts)
log "done"
