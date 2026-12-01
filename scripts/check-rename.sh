#!/usr/bin/env bash
# Fails on any remaining occurrence of the project's old names outside the
# allowlist (scripts/rename-allowlist.txt): "Who" as a name, the old package
# and error names, the old request prefix, old identifier prefixes, and the
# earlier "50x" names. Scans every file git tracks or would track (ignored
# dependencies and build output are not part of the repository) and every
# file path. Never scanned: programs/vault/base/, apps/site/, .git/.
#
#   scripts/check-rename.sh [repository root]
#
# Allowlist lines: `path | text on the line | reason`; blank lines and lines
# starting with `#` are ignored. An occurrence is allowed when an entry names
# its file and its line contains the entry's text. Every entry needs a reason,
# and an entry that allows nothing fails the check.
set -euo pipefail

ROOT="$(cd "${1:-$(dirname "${BASH_SOURCE[0]}")/..}" && pwd)"
ALLOWLIST_PATH="scripts/rename-allowlist.txt"
ALLOWLIST="${ROOT}/${ALLOWLIST_PATH}"

# "Who" and "50x" take a left boundary that excludes base64 characters, so
# encoded bytes in evidence files cannot match by chance; "Who" must not run
# on into a lowercase letter ("Whoever", "Whose", "Whole" are English).
PATTERN='(^|[^A-Za-z0-9_+/])Who([^a-z]|$)|WhoError|who-core|who:|who_|WHO_|(^|[^A-Za-z0-9_+/])50x|fiftyx|FiftyX|FIFTYX_'
PATHSPEC=(. ':(exclude)programs/vault/base/' ':(exclude)apps/site/' ":(exclude)${ALLOWLIST_PATH}")

failures=0
fail() {
  printf '%s\n' "$*" >&2
  failures=$((failures + 1))
}

entry_paths=()
entry_texts=()
entry_used=()
if [[ -f "$ALLOWLIST" ]]; then
  number=0
  while IFS= read -r raw || [[ -n "$raw" ]]; do
    number=$((number + 1))
    [[ -z "${raw//[[:space:]]/}" || "$raw" =~ ^[[:space:]]*# ]] && continue
    IFS='|' read -r path text reason extra <<<"$raw"
    trim() { local value="$1"; value="${value#"${value%%[![:space:]]*}"}"; printf '%s' "${value%"${value##*[![:space:]]}"}"; }
    path="$(trim "$path")"
    text="$(trim "$text")"
    reason="$(trim "${reason:-}")"
    if [[ -z "$path" || -z "$text" || -z "$reason" || -n "${extra:-}" ]]; then
      fail "${ALLOWLIST_PATH}:${number}: an entry is \`path | text | reason\`, and every entry needs a reason"
      continue
    fi
    entry_paths+=("$path")
    entry_texts+=("$text")
    entry_used+=(0)
  done <"$ALLOWLIST"
fi

allowed() {
  local path="$1" content="$2" index
  for index in "${!entry_paths[@]}"; do
    if [[ "${entry_paths[$index]}" == "$path" && "$content" == *"${entry_texts[$index]}"* ]]; then
      entry_used[index]=1
      return 0
    fi
  done
  return 1
}

while IFS= read -r hit; do
  [[ -z "$hit" ]] && continue
  path="${hit%%:*}"
  rest="${hit#*:}"
  line="${rest%%:*}"
  content="${rest#*:}"
  allowed "$path" "$content" || fail "${path}:${line}: ${content:0:200}"
done < <(git -C "$ROOT" grep --untracked -n -I -E -e "$PATTERN" -- "${PATHSPEC[@]}" || true)

while IFS= read -r path; do
  [[ -z "$path" ]] && continue
  fail "${path}: the file path carries an old name"
done < <(git -C "$ROOT" ls-files --cached --others --exclude-standard -- "${PATHSPEC[@]}" | grep -E "$PATTERN" || true)

for index in "${!entry_paths[@]}"; do
  if [[ "${entry_used[$index]}" -eq 0 ]]; then
    fail "${ALLOWLIST_PATH}: stale entry, allows nothing: ${entry_paths[$index]} | ${entry_texts[$index]}"
  fi
done

if [[ "$failures" -gt 0 ]]; then
  printf 'check-rename: %d failure(s)\n' "$failures" >&2
  exit 1
fi
printf 'check-rename: no old names outside the allowlist\n'
