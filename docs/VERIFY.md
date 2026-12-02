# Reproducible build verification

This document gives the exact steps to rebuild the B2 vault program from source and verify that the resulting Solana SBF binary matches the bytecode deployed on Solana mainnet-beta byte for byte.

## Deployed mainnet references

| Field | Value |
| --- | --- |
| Cluster | Solana `mainnet-beta` (genesis hash shown by `solana genesis-hash --url https://api.mainnet-beta.solana.com`) |
| Program ID | `E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6` |
| ProgramData account | `FMRtDzwzMd6ESNbg4eJdi1FtG1EVqJcQRPpPdjSYNC9H` |
| Upgrade authority | One key held by the team (shown by `solana program show`) |
| Last deployed slot (verified) | `476198906` |
| Solana platform-tools version | `v1.54` (`programs/vault/Cargo.toml`: `[workspace.metadata.solana] tools-version = "v1.54"`) |
| Reproducing build platform | macOS arm64 (Apple Silicon) |
| Built ELF size (macOS arm64) | `130,056` bytes |
| Expected SHA-256 (exact 130,056-byte ELF, macOS arm64) | `ffe568796a855c0cf03976fd4c097540ee0117bfb36ace1e2bcacdd18c790bc3` |
| Expected SHA-256 (trailing-zero-trimmed 130,041 bytes, macOS arm64) | `1eb30b4d16ec7d249a00fa9b1004324e8a8b4683f9483c8ea7734f2ab798ac82` |

## Prerequisites

- **macOS arm64 (Apple Silicon)** reproduces the deployed mainnet binary byte for byte. Building on **Linux x86_64** (`ubuntu-latest`) with the same Agave CLI (`v3.1.10`) and platform-tools `v1.54` compiles cleanly but produces a different ELF; CI prints the Linux x86_64 hash with a warning. A container-based cross-platform reproducible build is not yet in place.
- Agave / Solana CLI with `cargo-build-sbf` (tested with `solana-cli 3.0.15` and `v3.1.10`, which download platform-tools `v1.54` automatically on `--tools-version v1.54`).
- `shasum` (macOS) or `sha256sum` (Linux).

## Step 1: Rebuild the mainnet vault program from source

Run from the repository root with `RUSTFLAGS` unset so no host-specific flags alter the SBF output (this is the exact SBF build command run by `bash scripts/build-mainnet-vault.sh`):

```bash
cd programs/vault
unset RUSTFLAGS
cargo build-sbf --tools-version v1.54 --manifest-path program/Cargo.toml -- --features bpf-entrypoint,mainnet
```

Verify the compiled binary's length and SHA-256:

```bash
shasum -a 256 target/deploy/vault_program.so
# Expected:
# ffe568796a855c0cf03976fd4c097540ee0117bfb36ace1e2bcacdd18c790bc3  target/deploy/vault_program.so
```

(The Cargo workspace patch `programs/vault/patches/spr-merkle-tree` is also independently verified against the published crates.io archive by `bash scripts/check-patches.sh`.)

## Step 2: Dump the deployed mainnet bytecode and compare

Solana's `BPFLoaderUpgradeab1e` stores the deployed ELF inside `ProgramData` starting at byte offset 45, zero-padded to the allocated account buffer length (`139,520` bytes on mainnet). Dump the on-chain program and compare both the exact ELF prefix and the zero-padded tail:

```bash
solana program dump --url https://api.mainnet-beta.solana.com \
  E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6 \
  onchain_vault_program.so

BUILT_LEN=$(wc -c < target/deploy/vault_program.so | tr -d ' ')
head -c "$BUILT_LEN" onchain_vault_program.so | shasum -a 256
# Expected:
# ffe568796a855c0cf03976fd4c097540ee0117bfb36ace1e2bcacdd18c790bc3  -
```

Confirm that all remaining bytes after `$BUILT_LEN` in `onchain_vault_program.so` are zero:

```bash
tail -c +"$((BUILT_LEN + 1))" onchain_vault_program.so | tr -d '\0' | wc -c
# Expected: 0
```

## Notes on verifying keys and reproducibility

- The mainnet verifying keys (`programs/vault/program/src/verifier/mainnet/*.vk.rs`) are committed directly in the repository and compiled into the SBF binary under `--features mainnet`, so rebuilding the SBF binary does not require the private proving keys.
- Verifying that the on-chain binary matches this source proves that the deployed program runs the exact circuit verifiers and instruction logic in `programs/vault/program/src/`. It does **not** eliminate the single-party Groth16 setup trust assumption documented in [`docs/CIRCUITS.md`](CIRCUITS.md) and [`docs/SETUP.md`](SETUP.md).
- On-chain reproducibility is checked automatically in CI (`.github/workflows/ci.yml`): `verify-program` rebuilds `vault_program.so` on a `macos-15` (arm64) runner with platform-tools `v1.54` and fails if its SHA-256 differs from `ffe568796a855c0cf03976fd4c097540ee0117bfb36ace1e2bcacdd18c790bc3`, while the Linux `test` job prints its Linux x86_64 hash and warns if it differs.
