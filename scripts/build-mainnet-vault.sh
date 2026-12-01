#!/usr/bin/env bash
# Builds a mainnet vault program and its native helper, never into
# target/deploy or target/release, which the localnet build uses:
#
#   bash scripts/build-mainnet-vault.sh         the program after the S5c upgrade (--features mainnet):
#                                               target/mainnet/deploy/vault_program.so and
#                                               target/mainnet/vault-prover-mainnet; keys in
#                                               B2_MAINNET_KEYS (default .cache/mainnet/zk/vault-program-v2),
#                                               checked against docs/SETUP.md and docs/mainnet-rollout.md
#   bash scripts/build-mainnet-vault.sh beta    the deployed beta (--features mainnet-beta):
#                                               target/beta/deploy-mainnet-beta/vault_program.so and
#                                               target/beta/vault-prover-mainnet-beta; keys in
#                                               .cache/mainnet/zk/vault-program, checked against docs/SETUP.md
#
# Platform tools v1.54, as build-vault.sh. Run scripts/build-vault.sh first (it compiles the circuits).
# Deploys nothing.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VAULT="${ROOT}/programs/vault"
MODE="${1:-mainnet}"

log() { printf '[build-mainnet-vault] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

case "$MODE" in
  beta)
    FEATURE="mainnet-beta"; OUT="${VAULT}/target/beta"; DEPLOY="${OUT}/deploy-mainnet-beta"; HELPER="${OUT}/vault-prover-mainnet-beta"
    KEYS="${ROOT}/.cache/mainnet/zk/vault-program"; CIRCUITS=(deposit release shield transfer1 transfer2 unshield); DOCS=("${ROOT}/docs/SETUP.md") ;;
  mainnet)
    FEATURE="mainnet"; OUT="${VAULT}/target/mainnet"; DEPLOY="${OUT}/deploy"; HELPER="${OUT}/vault-prover-mainnet"
    KEYS="${B2_MAINNET_KEYS:-${ROOT}/.cache/mainnet/zk/vault-program-v2}"; CIRCUITS=(deposit release shield vault_universal unshield)
    DOCS=("${ROOT}/docs/SETUP.md") ;;
  *) die "the mode is mainnet (default) or beta" ;;
esac

[[ -f "${KEYS}/SHA256SUMS" ]] || die "no key directory at ${KEYS#"${ROOT}/"}"
(cd "$KEYS" && shasum -a 256 --check --quiet SHA256SUMS) || die "the keys differ from their SHA256SUMS"
for circuit in "${CIRCUITS[@]}"; do
  for file in pk.bin vk.bin; do
    sha="$(shasum -a 256 "${KEYS}/${circuit}/${file}" | cut -c1-64)"
    grep -qF "| ${circuit} | \`${file}\` | \`${sha}\` |" "${DOCS[@]}" || die "${circuit}/${file} is not a key the docs record"
  done
done
log "keys match SHA256SUMS and the docs"

cd "$VAULT"
mkdir -p "$DEPLOY"
# The program shares the beta's target directory (its dependencies are the same); only the output differs.
log "building the ${FEATURE} program"
(unset RUSTFLAGS; CARGO_TARGET_DIR="${VAULT}/target/beta" cargo build-sbf --tools-version v1.54 --manifest-path program/Cargo.toml --sbf-out-dir "$DEPLOY" -- --features "bpf-entrypoint,${FEATURE}")
log "building its vault-prover"
CARGO_TARGET_DIR="${VAULT}/target/beta" RUSTFLAGS="--remap-path-prefix=${HOME}=~ --remap-path-prefix=${ROOT}=b2" cargo build --release -p vault-prover --no-default-features --features "$FEATURE"
rm -f "$HELPER"
cp "${VAULT}/target/beta/release/vault-prover" "$HELPER"
shasum -a 256 "${DEPLOY}/vault_program.so" "$HELPER" | sed "s#${ROOT}/##"
log "done"
