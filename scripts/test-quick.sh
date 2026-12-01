#!/usr/bin/env bash
# pnpm test:quick: the check after every change, in about 15 seconds. No
# localnet, no browser, no mainnet. In parallel: typecheck, every test that
# needs no localnet and no browser (vitest.quick.config.ts), check-anon on
# the repository's files, check-rename, and the desktop and web builds (the
# web build fails when b2-core imports a Node API web/src/shims/ lacks).
# Needs scripts/build-vault.sh once (the circuit artifacts the web build copies).
# pnpm test:local stays the full suite, run before a release.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
LOGS="$(mktemp -d "${TMPDIR:-/tmp}/b2-quick-XXXXXX")"
started=$(date +%s)

STEPS=(typecheck tests check-anon check-rename build-desktop build-web)
run() {
  case "$1" in
    typecheck) pnpm typecheck ;;
    tests) pnpm exec vitest run --config vitest.quick.config.ts ;;
    check-anon) node scripts/check-anon.ts --no-bundle ;;
    check-rename) bash scripts/check-rename.sh ;;
    build-desktop) pnpm --filter b2-desktop build ;;
    build-web) bash scripts/build-web.sh ;;
  esac
}

pids=()
for step in "${STEPS[@]}"; do
  (
    begun=$(date +%s)
    run "$step" > "${LOGS}/${step}.log" 2>&1
    code=$?
    echo "${code} $(($(date +%s) - begun))" > "${LOGS}/${step}.status"
  ) &
  pids+=("$!")
done
wait "${pids[@]}"

failed=()
for step in "${STEPS[@]}"; do
  read -r code seconds < "${LOGS}/${step}.status"
  if [[ "$code" == 0 ]]; then
    printf '[quick] ok    %-14s %4ss\n' "$step" "$seconds"
  else
    printf '[quick] FAIL  %-14s %4ss  (exit %s)\n' "$step" "$seconds" "$code"
    failed+=("$step")
  fi
done
for step in ${failed[@]+"${failed[@]}"}; do
  printf '\n[quick] --- %s: last 40 lines of %s ---\n' "$step" "${LOGS}/${step}.log"
  tail -n 40 "${LOGS}/${step}.log"
done
printf '[quick] %s in %ss; logs in %s\n' "$([[ ${#failed[@]} == 0 ]] && echo "passed" || echo "FAILED: ${failed[*]-}")" "$(($(date +%s) - started))" "$LOGS"
[[ ${#failed[@]} == 0 ]]
