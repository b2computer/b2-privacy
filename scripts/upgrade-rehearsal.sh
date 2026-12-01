#!/usr/bin/env bash
# Prepares the S5b upgrade rehearsal (tests/localnet/s5b.test.ts): a worktree
# of branch mainnet-beta at 8828ce8 in .cache/s5b-beta, its packages, and its
# localnet vault program (test keys). Its client also needs that commit's
# vault helper and compiled circuits: B2_OLD_PROVER and B2_OLD_ZK_DIR name an
# existing build; without them, the worktree's scripts/build-vault.sh makes
# one (it compiles the old circuits). Deploys nothing.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OLD="${ROOT}/.cache/s5b-beta"
COMMIT="8828ce8"

log() { printf '[upgrade-rehearsal] %s\n' "$*" >&2; }

if [[ ! -d "$OLD" ]]; then
  log "worktree of ${COMMIT} in .cache/s5b-beta"
  git -C "$ROOT" worktree add --detach "$OLD" "$COMMIT" >/dev/null
fi
[[ "$(git -C "$OLD" rev-parse --short=7 HEAD)" == "$COMMIT" ]] || { log "error: .cache/s5b-beta is not at ${COMMIT}"; exit 1; }
(cd "$OLD" && pnpm install --frozen-lockfile --prefer-offline >/dev/null)
if [[ -z "${B2_OLD_PROVER:-}" || -z "${B2_OLD_ZK_DIR:-}" ]]; then
  log "no B2_OLD_PROVER / B2_OLD_ZK_DIR: building the old circuits and helper"
  (cd "$OLD" && bash scripts/build-vault.sh)
else
  log "building the old localnet program"
  (cd "$OLD/programs/vault" && unset RUSTFLAGS CARGO_TARGET_DIR && cargo build-sbf --tools-version v1.54 --manifest-path program/Cargo.toml -- --features bpf-entrypoint,test-keys)
fi
cp "${ROOT}/tests/upgrade/old-client.ts" "${OLD}/s5b-old-client.ts"
log "ready: .cache/s5b-beta/programs/vault/target/deploy/vault_program.so"
