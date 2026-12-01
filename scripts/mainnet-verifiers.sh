#!/usr/bin/env bash
# Writes the mainnet verifying-key modules of the vault program from a key
# directory made by `vault-setup`:
#
#   bash scripts/mainnet-verifiers.sh <key-dir>            mainnet_beta/ (docs/SETUP.md; transfer1/transfer2,
#                                                          from the program as it was at 8828ce8)
#   bash scripts/mainnet-verifiers.sh <key-dir> mainnet    mainnet/ (docs/mainnet-rollout.md; vault_universal)
#
# `zolana zk export-verifier` checks every pk.bin, vk.bin and metadata.json
# against <key-dir>/SHA256SUMS and writes the modules over the test-key ones;
# they are moved to mainnet_beta/ and the test-key modules restored. zolana
# marks every single-party key as an untrusted setup and gates it behind
# `insecure-test-setup`; the only change made here is that gate, which becomes
# `single-party-setup` (turned on by `mainnet-beta`) so a mainnet-beta build
# never enables the test-key feature. Everything else is the exporter's output.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KEYS="$(cd "${1:?usage: mainnet-verifiers.sh <key-dir> [mainnet]}" && pwd)"
TARGET="${2:-mainnet_beta}"
VAULT="${ROOT}/programs/vault"
VERIFIER="${VAULT}/program/src/verifier"
case "$TARGET" in
  mainnet_beta) CIRCUITS=(deposit release shield transfer1 transfer2 unshield); DOC="docs\/SETUP.md" ;;
  mainnet) CIRCUITS=(deposit release shield vault_universal unshield); DOC="docs\/mainnet-rollout.md" ;;
  *) echo "the target is mainnet_beta or mainnet" >&2; exit 1 ;;
esac

git -C "$ROOT" diff --quiet -- "$VERIFIER"/*.vk.rs || { echo "the test-key modules have local changes" >&2; exit 1; }
(cd "$VAULT" && "${ROOT}/.localnet/bin/zolana" zk export-verifier --manifest-path program/Cargo.toml --checksums "${KEYS}/SHA256SUMS" --out "$KEYS")
mkdir -p "${VERIFIER}/${TARGET}"
# The module list and the wrappers, unchanged: each wrapper includes the key beside it.
cp "${VERIFIER}/mod.rs" "${VERIFIER}/${TARGET}/mod.rs"
for circuit in "${CIRCUITS[@]}"; do
  cp "${VERIFIER}/${circuit}.rs" "${VERIFIER}/${TARGET}/${circuit}.rs"
done
for circuit in "${CIRCUITS[@]}"; do
  sed -e 's/^#\[cfg(not(feature = "insecure-test-setup"))\]$/#[cfg(not(feature = "single-party-setup"))]/' \
    -e "s/^compile_error!(\"VERIFYINGKEY comes from an insecure test setup: /compile_error!(\"VERIFYINGKEY comes from a single-party setup (${DOC}): /" \
    "${VERIFIER}/${circuit}.vk.rs" >"${VERIFIER}/${TARGET}/${circuit}.vk.rs"
  grep -q 'feature = "single-party-setup"' "${VERIFIER}/${TARGET}/${circuit}.vk.rs" || { echo "${circuit}: gate not found" >&2; exit 1; }
done
git -C "$ROOT" checkout -- "$VERIFIER"/*.vk.rs
echo "wrote ${VERIFIER#"${ROOT}/"}/${TARGET}/ for ${CIRCUITS[*]}"
