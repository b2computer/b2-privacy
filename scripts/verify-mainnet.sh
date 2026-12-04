#!/usr/bin/env bash
# Rebuild the vault program from this source (docs/VERIFY.md, step 1), dump the program deployed on Solana
# mainnet-beta (step 2), and compare their SHA-256 hashes.
#   bash scripts/verify-mainnet.sh            # public mainnet RPC
#   RPC=<your RPC URL> bash scripts/verify-mainnet.sh
# Byte-for-byte reproduction is on macOS arm64 with platform-tools v1.54 (docs/VERIFY.md, Prerequisites).
set -euo pipefail

PROGRAM_ID="E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6"
RPC="${RPC:-https://api.mainnet-beta.solana.com}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

sha256() { if command -v shasum >/dev/null; then shasum -a 256 | awk '{print $1}'; else sha256sum | awk '{print $1}'; fi; }

for tool in cargo-build-sbf solana; do
  command -v "$tool" >/dev/null || { echo "missing $tool: install the Agave / Solana CLI (docs/VERIFY.md, Prerequisites)" >&2; exit 2; }
done

echo "Building the vault program from source ($(uname -sm))..."
(
  cd "$ROOT/programs/vault"
  unset RUSTFLAGS
  cargo build-sbf --tools-version v1.54 --manifest-path program/Cargo.toml --sbf-out-dir "$WORK" -- --features bpf-entrypoint,mainnet >"$WORK/build.log" 2>&1
) || { tail -20 "$WORK/build.log" >&2; exit 1; }
BUILT="$WORK/vault_program.so"
BUILT_LEN=$(wc -c <"$BUILT" | tr -d ' ')

echo "Dumping $PROGRAM_ID from mainnet-beta..."
solana program dump --url "$RPC" "$PROGRAM_ID" "$WORK/onchain.so" >/dev/null

# The loader stores the ELF zero-padded to the account's length: compare the ELF's bytes, then check the tail is zeros.
BUILT_HASH=$(sha256 <"$BUILT")
ONCHAIN_HASH=$(head -c "$BUILT_LEN" "$WORK/onchain.so" | sha256)
TAIL_NONZERO=$(tail -c +"$((BUILT_LEN + 1))" "$WORK/onchain.so" | tr -d '\0' | wc -c | tr -d ' ')

echo "Built from source: $BUILT_HASH ($BUILT_LEN bytes)"
echo "On mainnet:        $ONCHAIN_HASH (its leading $BUILT_LEN bytes; non-zero bytes after them: $TAIL_NONZERO)"
if [ "$BUILT_HASH" = "$ONCHAIN_HASH" ] && [ "$TAIL_NONZERO" = "0" ]; then
  echo "MATCH"
else
  echo "DIFFERENT"
  exit 1
fi
