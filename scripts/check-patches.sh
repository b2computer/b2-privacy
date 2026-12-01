#!/usr/bin/env bash
# Fails unless programs/vault/patches/spr-merkle-tree is the published crate
# spr-merkle-tree 0.10.0 (checked by its registry sha256) changed in exactly
# the lines of programs/vault/patches/spr-merkle-tree.diff, plus the added
# LICENSE and PATCH.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PATCHES="${ROOT}/programs/vault/patches"
CRATE="spr-merkle-tree-0.10.0"
SHA256="6821e9a5c499e6d517561a8d5c60f8b62234875cd7e407e3151bd049ad8a6b21"

die() { printf '[check-patches] error: %s\n' "$*" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cache="${CARGO_HOME:-$HOME/.cargo}/registry/cache"
archive=""
if [[ -d "$cache" ]]; then
  archive="$(find "$cache" -name "${CRATE}.crate" 2>/dev/null | head -n 1 || true)"
fi
if [[ -z "$archive" ]]; then
  archive="${work}/${CRATE}.crate"
  curl -sSfL -o "$archive" "https://static.crates.io/crates/spr-merkle-tree/${CRATE}.crate"
fi
[[ "$(shasum -a 256 "$archive" | cut -d' ' -f1)" == "$SHA256" ]] || die "${archive} is not the published ${CRATE}"
tar xzf "$archive" -C "$work"

# Every file of the crate is present and, but for src/lib.rs, byte-identical.
extra="$(cd "${PATCHES}/spr-merkle-tree" && find . -type f ! -name LICENSE ! -name PATCH.md | sort)"
upstream="$(cd "${work}/${CRATE}" && find . -type f | sort)"
[[ "$extra" == "$upstream" ]] || die "the patched copy does not have the crate's files"
while IFS= read -r file; do
  [[ "$file" == "./src/lib.rs" ]] && continue
  cmp -s "${work}/${CRATE}/${file}" "${PATCHES}/spr-merkle-tree/${file}" || die "${file} differs from the published crate"
done <<<"$upstream"
actual="$(cd "$work" && diff -ruN --label upstream/src/lib.rs --label patched/src/lib.rs "${CRATE}/src/lib.rs" "${PATCHES}/spr-merkle-tree/src/lib.rs" || true)"
[[ "$actual" == "$(cat "${PATCHES}/spr-merkle-tree.diff")" ]] || die "src/lib.rs differs from the published crate by more than spr-merkle-tree.diff"
cmp -s "${PATCHES}/spr-merkle-tree/LICENSE" "${ROOT}/programs/vault/LICENSE" || die "LICENSE is not the Apache License 2.0 text of programs/vault/LICENSE"
printf '[check-patches] spr-merkle-tree: the published %s with only the two lines of spr-merkle-tree.diff\n' "$CRATE" >&2
