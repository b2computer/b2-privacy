#!/usr/bin/env bash
# Runs the mainnet beta's localnet tests (tests/mainnet/caps.test.ts): the
# usual localnet, with the `mainnet-beta` vault program also loaded at its own
# program ID (B2_BETA_PROGRAM, scripts/localnet.sh). Needs
# scripts/build-vault.sh and scripts/build-mainnet-vault.sh first.
#
#   bash scripts/mainnet-localnet.sh [vitest arguments]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BETA="${ROOT}/programs/vault/target/beta"
export B2_BETA_PROGRAM="${BETA}/deploy-mainnet-beta/vault_program.so"
export B2_BETA_PROVER="${BETA}/vault-prover-mainnet-beta"
export B2_BETA_ZK_DIR="${B2_MAINNET_KEYS:-${ROOT}/.cache/mainnet/zk/vault-program}"
[[ -f "$B2_BETA_PROGRAM" && -x "$B2_BETA_PROVER" ]] || { echo "run scripts/build-mainnet-vault.sh first" >&2; exit 1; }
cd "$ROOT"
exec bash scripts/localnet.sh run -- pnpm exec vitest run --config vitest.mainnet.config.ts tests/mainnet/caps.test.ts "$@"
