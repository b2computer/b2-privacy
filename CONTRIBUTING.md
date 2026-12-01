# Contributing

Contributions, security reviews, and cryptanalytic feedback are welcome.

## Development setup

Prerequisites: Node.js >= 24, `pnpm` 10.30, Rust (`rustup`, toolchain `1.98.1` is installed automatically by `build-vault.sh`), and Solana CLI (`cargo-build-sbf` supporting platform-tools `v1.54`).

```bash
pnpm install --frozen-lockfile
bash scripts/build-vault.sh
pnpm test:quick
```

## Required checks before opening a pull request

Every pull request must pass CI (`.github/workflows/ci.yml`), which runs:

1. `pnpm test:quick` — TypeScript typecheck, unit/vault-Rust/mainnet-fake tests (`vitest.quick.config.ts`), `check-anon`, `check-rename`, desktop renderer build, and browser WASM build (`scripts/build-web.sh`).
2. `bash scripts/check-patches.sh` — Verifies `programs/vault/patches/spr-merkle-tree` matches the published crates.io archive plus `spr-merkle-tree.diff`.
3. `gitleaks git .` — Verifies no secrets, keys, or RPC URLs with embedded tokens appear in commits.
4. Mainnet SBF build check — Verifies `programs/vault/program` builds reproducibly under platform-tools `v1.54` (if you intentionally change the on-chain program, document the new SHA-256 in `docs/VERIFY.md` and explain why).

## Coding and privacy hygiene

- Never commit `.env` files, private keys, keypairs, recovery phrases, RPC URLs with API keys, server hostnames/IPs, or personal machine paths.
- Keep commit authorship clean and timestamps in UTC (`TZ=UTC`).
- Use the term **SKAS (split-key atomic settlement)** in user-facing documentation; do not rename existing code identifiers unless coordinating a breaking change.
- Any change to circuits (`programs/vault/program/src/circuits/`), lock terms, or DLEQ proofs must include corresponding Rust and TypeScript test vectors and update `docs/SPEC.md` and `docs/CIRCUITS.md`.
- For security issues, follow [`SECURITY.md`](SECURITY.md) instead of opening a public pull request or issue.
