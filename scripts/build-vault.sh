#!/usr/bin/env bash
# Builds programs/vault from cold for the localnet tests:
#   - circuits, keys and verifiers with the pinned `zolana zk compile --test --skip-wasm`
#     (base/ first, checked byte-identical to upstream before and after)
#   - both SBF programs with platform tools v1.54; the vault with `test-keys`,
#     the insecure verifying keys of `zolana zk compile --test` (localnet only)
#   - the native helper `vault-prover`, its test-only twin `vault-prover-raw`
#     (feature `test-raw`), and the Rust test binaries
# Never deploys anything; scripts/localnet.sh loads the programs at genesis.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VAULT="${ROOT}/programs/vault"
ZOLANA="${ROOT}/.localnet/bin/zolana"
TOOLCHAIN="1.98.1"
SBF_TOOLS="v1.54"

log() { printf '[build-vault] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

[[ -x "$ZOLANA" ]] || bash "${ROOT}/scripts/localnet.sh" install
command -v cargo-build-sbf >/dev/null 2>&1 || die "cargo-build-sbf (Agave) is not on PATH"
if ! rustup toolchain list | grep -q "^${TOOLCHAIN}-"; then
  log "installing Rust ${TOOLCHAIN}"
  rustup toolchain install "$TOOLCHAIN" --profile minimal -c clippy,rustfmt
fi

cd "$VAULT"
check_base() {
  (cd base && shasum -a 256 --check --quiet UPSTREAM.sha256) || die "base/ is not the unmodified upstream program ($1)"
}

check_base "before compiling"
log "compiling the base circuits"
"$ZOLANA" zk compile --test --skip-wasm --manifest-path base/Cargo.toml >"${VAULT}/target-zk-base.log" 2>&1 ||
  { tail -n 40 "${VAULT}/target-zk-base.log" >&2; die "zk compile of base failed"; }
check_base "after compiling: the regenerated verifiers must equal upstream"
log "compiling the vault circuits"
"$ZOLANA" zk compile --test --skip-wasm --manifest-path program/Cargo.toml >"${VAULT}/target-zk-vault.log" 2>&1 ||
  { tail -n 40 "${VAULT}/target-zk-vault.log" >&2; die "zk compile of the vault failed"; }
rm -f "${VAULT}/target-zk-base.log" "${VAULT}/target-zk-vault.log"

log "building the SBF programs (platform tools ${SBF_TOOLS})"
cargo build-sbf --tools-version "$SBF_TOOLS" --manifest-path base/Cargo.toml -- --features bpf-entrypoint
cargo build-sbf --tools-version "$SBF_TOOLS" --manifest-path program/Cargo.toml -- --features bpf-entrypoint,test-keys

log "building vault-prover and the Rust tests"
# Host builds only (the SBF programs above keep their reproducible build):
# source paths in panic messages name no home directory. The last match wins.
export RUSTFLAGS="--remap-path-prefix=${HOME}=~ --remap-path-prefix=${ROOT}=b2"
cargo build --release -p vault-prover
# Test-only twin with the operations that skip the helper's own checks (src/raw.rs).
cargo build --release -p vault-prover --features test-raw --bin vault-prover-raw
cargo test --release -p vault-tests --no-run
cargo test --release -p vault-program --features circuits,test-keys --no-run
log "done"
