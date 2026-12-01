#!/usr/bin/env bash
# Local Solana Privacy Rings stack for b2-core tests.
#
#   scripts/localnet.sh install        download + checksum-verify the zolana CLI, artifacts, proving keys
#   scripts/localnet.sh start          install, then start validator + Photon + prover (detached)
#                                      and create the test mints (scripts/localnet-tokens.ts)
#   scripts/localnet.sh stop           stop the stack
#   scripts/localnet.sh status         show endpoint health
#   scripts/localnet.sh run -- CMD...  start, run CMD with the endpoints exported, stop
#
# Everything is pinned to zolana release cli-v0.10.0. The prover runs with
# auto-download disabled, so proving never reaches the network.
set -euo pipefail

RELEASE="cli-v0.10.0"
RELEASE_BASE="https://github.com/helius-labs/zolana/releases/download/${RELEASE}"
# Hashes of the CLI binaries as published in the release's SHA256SUMS; the
# download is checked against SHA256SUMS and against these pins.
PIN_ZOLANA_DARWIN_ARM64="3cf786d86ab8fc4af426282e85511081a2172af8a97367f9c001a71c357443f0"
PIN_ZOLANA_LINUX_X64="3ad80217e630cf74def3679f39f06c6c0f8a3b71812e0a901a8569f7461b0ce5"

# Proving keys for the transfer shapes b2-core uses (1 or 2 inputs, up to 4
# outputs). The prover would otherwise fetch them lazily during a proof.
KEYS_BASE="https://d3gbdb0egjwcw9.cloudfront.net/proving-keys/78751f5d1c591777"
PROVING_KEYS=(
  "transfer_confidential_1_2.key c0b5c1a1081136911a6ad5496fb989ed26d85b09e983a4d5048cff96e0833d85"
  "transfer_confidential_1_4.key 4dea477eb3accc708975c4f258a9a58b8d5e21d2cc0dfa28ad47ba46b0fe7bff"
  "transfer_confidential_2_2.key 51380b1264737ebd4d31f40ebf6874db039078ce998d4fa187c049ace99798bb"
  "transfer_confidential_2_4.key 835d0d4c5ff4d4be96902faa4cb2fe2ee2e413afe678729e853351e6c31c156b"
)
# `zolana dev start` always hands the prover this directory.
ZOLANA_HOME="${HOME}/.config/zolana"
KEYS_DIR="${ZOLANA_HOME}/proving-keys"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# With any --sbf-program, `zolana dev start` loads only the programs it is
# given, so the release set it would load by default is passed explicitly:
# "program-id release asset sha256", each also listed in its release's SHA256SUMS.
RELEASE_PROGRAMS=(
  "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW shielded-pool-v1.0.0 shielded_pool_program.so dc68dd2793403f3aa23102cfbaba580eb612def73c05685a7ef99787d08030a2"
  "regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ user-registry-v1.0.0 spr_user_registry.so cec2bce45f00d4693a8e3393b84d9b3a38e5aab08016a35b32164ebe0e03f43b"
  "SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG cli-v0.10.0 squads_smart_account_program-cli-v0.10.0.so 1c95bd7be140589d2aec38a85d7ecfe70ec69639277f622c898f821ab1d636fa"
)
ACCOUNTS_ASSET="accounts-cli-v0.10.0.tar.gz"
PIN_ACCOUNTS="a9415431f0f6b05948d146f0ed1f3d967a11678851bbb5b3d5939d2f5ac42312"
# Local programs loaded into the validator at genesis when built
# (scripts/build-vault.sh): the unmodified timelock escrow and the vault.
VAULT_PROGRAM_ID="793brjEpE1QmwpK9FxuxNfVdNEzmEdii4ao7FBZ12TPE"
LOCAL_PROGRAMS=(
  "2ehy1rrRKT3KEVNN6pLmHeiUedwazPZezXXhwaLjCt5G ${ROOT}/programs/vault/target/deploy/timelock_escrow_program.so"
  "${VAULT_PROGRAM_ID} ${ROOT}/programs/vault/target/deploy/vault_program.so"
)
# Opt-in, for the mainnet beta's tests (scripts/mainnet-localnet.sh): a
# `mainnet-beta` build of the vault, loaded at its own program ID beside the
# localnet one. Nothing changes without B2_BETA_PROGRAM.
BETA_PROGRAM_ID="E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6"
if [[ -n "${B2_BETA_PROGRAM:-}" ]]; then
  LOCAL_PROGRAMS+=("${BETA_PROGRAM_ID} ${B2_BETA_PROGRAM}")
fi
STATE="${ROOT}/.localnet"
BIN="${STATE}/bin"
DL="${STATE}/dl"
LOGS="${STATE}/logs"
ZOLANA="${BIN}/zolana"

export ZOLANA_ENDPOINT="http://127.0.0.1:8899"
export ZOLANA_INDEXER_URL="http://127.0.0.1:8784"
export ZOLANA_PROVER_URL="http://127.0.0.1:3001"

log() { printf '[localnet] %s\n' "$*" >&2; }
die() { log "error: $*"; exit 1; }

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  else sha256sum "$1" | awk '{print $1}'; fi
}

platform() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) echo "darwin-arm64" ;;
    Linux-x86_64) echo "linux-x64" ;;
    *) die "unsupported platform $(uname -s)-$(uname -m)" ;;
  esac
}

pinned_cli_hash() {
  case "$1" in
    darwin-arm64) echo "$PIN_ZOLANA_DARWIN_ARM64" ;;
    linux-x64) echo "$PIN_ZOLANA_LINUX_X64" ;;
  esac
}

# Checks $file against its line in SHA256SUMS and against an optional pin.
verify_against_sums() {
  local file="$1" name="$2" pin="${3:-}"
  local listed actual
  listed="$(awk -v n="$name" '$2 == n {print $1}' "${DL}/SHA256SUMS")"
  [[ -n "$listed" ]] || die "$name is not listed in SHA256SUMS"
  actual="$(sha256_of "$file")"
  [[ "$actual" == "$listed" ]] || die "$name: sha256 $actual does not match SHA256SUMS $listed"
  if [[ -n "$pin" && "$listed" != "$pin" ]]; then
    die "$name: SHA256SUMS lists $listed, expected pin $pin"
  fi
  log "verified $name ($actual)"
}

install_cli() {
  local plat asset
  plat="$(platform)"
  asset="zolana-${plat}-${RELEASE}"
  mkdir -p "$BIN" "$DL" "$LOGS"
  if [[ ! -f "${DL}/SHA256SUMS" ]]; then
    log "downloading SHA256SUMS for ${RELEASE}"
    curl -sSfL -o "${DL}/SHA256SUMS" "${RELEASE_BASE}/SHA256SUMS"
  fi
  if [[ ! -f "${DL}/${asset}" ]]; then
    log "downloading ${asset}"
    curl -sSfL -o "${DL}/${asset}.part" "${RELEASE_BASE}/${asset}"
    mv "${DL}/${asset}.part" "${DL}/${asset}"
  fi
  verify_against_sums "${DL}/${asset}" "$asset" "$(pinned_cli_hash "$plat")"
  install -m 755 "${DL}/${asset}" "$ZOLANA"
  # Re-check the installed copy, in case anything changed it since.
  [[ "$(sha256_of "$ZOLANA")" == "$(pinned_cli_hash "$plat")" ]] || die "installed zolana does not match its pin"
}

install_artifacts() {
  log "fetching pinned localnet artifacts (zolana dev artifacts checks each SHA-256)"
  local out
  out="$("$ZOLANA" dev artifacts)"
  # The VARIABLE=path lines; `start` exports them, which `--sbf-program` requires.
  printf '%s\n' "$out" | grep -E '^[A-Z_]+=/' >"${STATE}/artifacts.env"
  PROVER_BIN="$(printf '%s\n' "$out" | awk -F= '$1 == "PROVER_BIN" {print $2}')"
  [[ -x "$PROVER_BIN" ]] || die "zolana dev artifacts did not report a prover binary"
  local plat
  plat="$(platform)"
  verify_against_sums "$PROVER_BIN" "prover-${plat}-${RELEASE}"
  local photon
  photon="$(printf '%s\n' "$out" | awk -F= '$1 == "ZOLANA_PHOTON_BIN" {print $2}')"
  [[ -n "$photon" ]] && verify_against_sums "$photon" "photon-${plat}-${RELEASE}"
}

install_proving_keys() {
  mkdir -p "$KEYS_DIR"
  local entry name pin path actual
  for entry in "${PROVING_KEYS[@]}"; do
    name="${entry%% *}"
    pin="${entry##* }"
    path="${KEYS_DIR}/${name}"
    # The pin must also be the hash the verified prover binary embeds for this key.
    grep -a -q "$pin" "$PROVER_BIN" || die "$name: pinned hash is not in the prover's key manifest"
    if [[ -f "$path" && "$(sha256_of "$path")" == "$pin" ]]; then
      log "proving key $name present and verified"
      continue
    fi
    log "downloading proving key $name"
    curl -sSfL -o "${path}.part" "${KEYS_BASE}/${name}"
    actual="$(sha256_of "${path}.part")"
    if [[ "$actual" != "$pin" ]]; then
      rm -f "${path}.part"
      die "$name: sha256 $actual does not match pin $pin"
    fi
    mv "${path}.part" "$path"
    log "verified proving key $name"
  done
}

# Downloads a release asset into .localnet/programs/<release>/ and checks it
# against that release's SHA256SUMS and the pin.
fetch_release_asset() {
  local release="$1" asset="$2" pin="$3"
  local dir="${STATE}/programs/${release}"
  mkdir -p "$dir"
  if [[ ! -f "${dir}/SHA256SUMS" ]]; then
    curl -sSfL -o "${dir}/SHA256SUMS" "https://github.com/helius-labs/zolana/releases/download/${release}/SHA256SUMS"
  fi
  if [[ ! -f "${dir}/${asset}" ]]; then
    log "downloading ${release}/${asset}"
    curl -sSfL -o "${dir}/${asset}.part" "https://github.com/helius-labs/zolana/releases/download/${release}/${asset}"
    mv "${dir}/${asset}.part" "${dir}/${asset}"
  fi
  local listed actual
  listed="$(awk -v n="$asset" '$2 == n {print $1}' "${dir}/SHA256SUMS")"
  actual="$(sha256_of "${dir}/${asset}")"
  [[ "$actual" == "$listed" && "$actual" == "$pin" ]] ||
    die "${release}/${asset}: sha256 ${actual} (SHA256SUMS ${listed:-missing}, pin ${pin})"
  log "verified ${release}/${asset}"
}

install_release_programs() {
  local entry id release asset pin
  for entry in "${RELEASE_PROGRAMS[@]}"; do
    read -r id release asset pin <<<"$entry"
    fetch_release_asset "$release" "$asset" "$pin"
  done
  fetch_release_asset "$RELEASE" "$ACCOUNTS_ASSET" "$PIN_ACCOUNTS"
  rm -rf "${STATE}/accounts"
  mkdir -p "${STATE}/accounts"
  tar -xzf "${STATE}/programs/${RELEASE}/${ACCOUNTS_ASSET}" -C "${STATE}/accounts"
}

# The snapshot unpacks to a single top-level directory or loose files.
account_dir() {
  local nested
  nested="$(find "${STATE}/accounts" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [[ -n "$nested" ]] && [[ -z "$(find "${STATE}/accounts" -mindepth 1 -maxdepth 1 -type f | head -n 1)" ]]; then
    echo "$nested"
  else
    echo "${STATE}/accounts"
  fi
}

cmd_install() {
  install_cli
  install_artifacts
  install_proving_keys
  install_release_programs
}

rpc_ok() {
  curl -s -m 2 -X POST "$ZOLANA_ENDPOINT" -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2>/dev/null | grep -q '"ok"'
}
prover_ok() { curl -s -m 2 "${ZOLANA_PROVER_URL}/health" 2>/dev/null | grep -q '"status":"ok"'; }
photon_ok() {
  curl -s -m 2 -X POST "$ZOLANA_INDEXER_URL" -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getIndexerHealth"}' 2>/dev/null | grep -q '"result"'
}

cmd_status() {
  local ok=0
  if rpc_ok; then log "validator  ${ZOLANA_ENDPOINT} ok"; else log "validator  ${ZOLANA_ENDPOINT} down"; ok=1; fi
  if photon_ok; then log "photon     ${ZOLANA_INDEXER_URL} ok"; else log "photon     ${ZOLANA_INDEXER_URL} down"; ok=1; fi
  if prover_ok; then log "prover     ${ZOLANA_PROVER_URL} ok"; else log "prover     ${ZOLANA_PROVER_URL} down"; ok=1; fi
  return $ok
}

cmd_start() {
  cmd_install
  if rpc_ok || prover_ok || photon_ok; then
    log "a stack is already listening; stopping it first"
    cmd_stop
  fi
  mkdir -p "$LOGS"
  local programs=() entry id path release asset pin
  for entry in "${RELEASE_PROGRAMS[@]}"; do
    read -r id release asset pin <<<"$entry"
    programs+=(--sbf-program "$id" "${STATE}/programs/${release}/${asset}")
  done
  programs+=(--account-dir "$(account_dir)")
  # The vault program is upgradeable, with the localnet upgrade authority
  # (scripts/localnet-keys.ts): its ProgramData account names the only key
  # that may set the config account.
  local authority
  authority="$(cd "$ROOT" && node --import ./scripts/resolve-ts.mjs scripts/localnet-keys.ts upgrade-authority)" || die "could not derive the localnet upgrade authority"
  for entry in "${LOCAL_PROGRAMS[@]}"; do
    id="${entry%% *}"
    path="${entry#* }"
    if [[ -f "$path" ]]; then
      if [[ "$id" == "$VAULT_PROGRAM_ID" || "$id" == "$BETA_PROGRAM_ID" ]]; then
        programs+=(--upgradeable-program "$id" "$path" "$authority")
      else
        programs+=(--sbf-program "$id" "$path")
      fi
      log "loading program ${id} from ${path#"$ROOT"/}"
    else
      log "program ${id} not built (${path#"$ROOT"/}); not loaded"
    fi
  done
  log "starting zolana dev stack (logs in ${LOGS})"
  set -a
  # shellcheck source=/dev/null
  source "${STATE}/artifacts.env"
  set +a
  # A new session, so the daemons outlive this shell and its process group.
  (cd "$STATE" && PATH="${BIN}:${PATH}" ZOLANA_PROVER_AUTO_DOWNLOAD=false \
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- \
    "$ZOLANA" dev start --log-dir "$LOGS" --prover-auto-download false ${programs[@]+"${programs[@]}"} \
    </dev/null >"${LOGS}/dev-start.out" 2>&1) || {
    tail -n 40 "${LOGS}/dev-start.out" >&2
    die "zolana dev start failed"
  }
  grep -q "Local validator environment is ready" "${LOGS}/dev-start.out" || {
    tail -n 40 "${LOGS}/dev-start.out" >&2
    die "zolana dev start did not report ready"
  }
  local tries=0
  until rpc_ok && photon_ok && prover_ok; do
    tries=$((tries + 1))
    [[ $tries -le 60 ]] || { cmd_status || true; die "stack did not become healthy"; }
    sleep 1
  done
  grep -q -- "--auto-download=false" "${LOGS}/dev-start.out" || die "prover was not started with auto-download disabled"
  cmd_status
  # Test mints A (6 decimals) and B (9), their SPL interfaces, a Token-2022
  # mint and test balances; keys are generated per run in .localnet/tokens/.
  node "${ROOT}/scripts/localnet-tokens.ts" || die "could not create the test mints"
  # The vault program's config account (TREASURY_OWNER), when the program is loaded.
  (cd "$ROOT" && node --import ./scripts/resolve-ts.mjs scripts/localnet-config.ts) || die "could not create the vault config account"
}

cmd_stop() {
  if [[ -x "$ZOLANA" ]]; then
    (cd "$STATE" && "$ZOLANA" dev start --stop >/dev/null 2>&1) || true
  fi
  # Anything zolana started from its cache that is still alive.
  local pids
  pids="$(pgrep -f "${ZOLANA_HOME}/cache/" || true)"
  if [[ -n "$pids" ]]; then
    log "terminating leftover stack processes: $(echo "$pids" | tr '\n' ' ')"
    kill $pids 2>/dev/null || true
    sleep 1
  fi
  log "stack stopped"
}

cmd_run() {
  [[ "${1:-}" == "--" ]] && shift
  [[ $# -gt 0 ]] || die "usage: localnet.sh run -- CMD..."
  cmd_start
  local status=0
  trap 'cmd_stop' EXIT
  "$@" || status=$?
  exit $status
}

case "${1:-}" in
  install) cmd_install ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  run) shift; cmd_run "$@" ;;
  *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac
