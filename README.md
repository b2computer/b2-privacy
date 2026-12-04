<p align="center">
  <img src="assets/banner.svg" alt="B2: private transfers on Solana, settled with SKAS" width="100%" />
</p>

[![CI](https://img.shields.io/badge/CI-ci.yml-blue)](.github/workflows/ci.yml)
[![Build: matches mainnet](https://img.shields.io/badge/build-matches%20mainnet-brightgreen)](docs/VERIFY.md)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-green)](LICENSE)
[![Status: mainnet beta](https://img.shields.io/badge/status-mainnet%20beta-orange)](docs/PRODUCTION_GATES.md)

> Mainnet beta. Open source, with a build that matches the program on mainnet. See [Status](#status).

[App](https://app.b2privacy.org) · [Specification](docs/SPEC.md) · [Privacy model](docs/PRIVACY.md) · [Audit scope](docs/AUDIT_SCOPE.md) · [Verify the build](docs/VERIFY.md)

## Why B2

Sending SOL publishes sender, recipient, and amount. Pool-based privacy hides the link inside a pool, but the user's wallet still deposits into and withdraws from that pool in public. With SKAS (split-key atomic settlement), a user's public wallet never has to interact with the pool program: it pays a one-time address, and the private side settles inside the vault.

<p align="center">
  <img src="assets/architecture.svg" alt="B2 architecture: a public wallet pays a one-time address; the entry market maker locks a note in the B2 vault program, which keeps its notes in the Helius Privacy Rings pool; the fee relay submits private transactions; the feed publishes the pool's tree to the B2 wallet; the exit market maker pays public addresses" width="100%" />
</p>

## Built on Helius Privacy Rings

B2 notes live in the shared Solana Privacy Rings (SPR) pool: the pool program [`ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW`](docs/SPEC.md) and its tree 0 [`777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor`](docs/ARCHITECTURE.md). The vault program holds them through one shared vault PDA and writes them with SPR `transact`, so they sit in the same tree, among the notes of every app that uses it. What this dependency means for B2, including that the pool is upgradeable by its authority, is in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md#limits).

## SKAS in one minute

An entry swap converts public SOL into a private vault note without the user's public wallet calling the vault or pool program ([`docs/SPEC.md`](docs/SPEC.md)):

1. **Key shares and cross-group DLEQ:** The user and the entry market maker each choose a secret scalar in $[1, 2^{250})$ ($u$ and $m$) and publish its Ed25519 point ($U = u \cdot B$ or $M = m \cdot B$) alongside its BabyJubjub counterpart ($u \cdot \mathrm{Base8}$ or $m \cdot \mathrm{Base8}$). Each side checks a 60,000-byte cross-group discrete-logarithm equality (DLEQ) proof binding both curve points to the same scalar, then derives the shared Solana address $J = U + M$, which neither party can spend alone.
2. **Lock inside the vault:** Before the user moves public funds, the entry market maker locks a private note of value $v$ inside the vault under a two-level Poseidon lock hash committing to both BabyJubjub shares, both reveal keys, an authorization-code hash $W = \mathrm{Poseidon}(w)$, and slot deadlines $T_1$ and $T_2$. The user verifies the lock transaction on-chain at finalized commitment.
3. **Public funding and authorization:** The user sends the quoted public SOL amount $a$ to $J$. Once finalized (on both configured RPCs outside loopback), the entry market maker returns the authorization code $w$.
4. **Claim with forced reveal:** The user spends the lock note via the universal Groth16 circuit `vault_universal` (`PATH_CLAIM`) using $u$ and $w$ (paying either the user's own private note or directly a recipient's `b2:` address). The circuit forces the transaction's public instruction data to carry an encrypted BabyJubjub reveal $(R, c)$ of $u$ to the entry market maker's reveal key.
5. **Sweep of $J$:** The entry market maker detects the lock's nullifier, decrypts $u$ from the on-chain reveal, computes $x = (u + m) \bmod L$, and sweeps $J$ with a standard Ed25519 signature after a random delay.
6. **Deadlines if abandoned:** If the user does not fund $J$ (or sends the wrong amount) before refund slot $T_1$, the entry market maker executes `REFUND` at or after $T_1$, recovering $v$ and revealing $m$ so the user can sweep any SOL at $J$ back. If the user funded $J$ and the entry market maker withholds $w$ without refunding, the user executes `LATE CLAIM` at or after $T_2$ without $w$, claiming $v$ while still revealing $u$ so the entry market maker can sweep $J$.

Either both legs settle or neither does. The exit direction mirrors this protocol between the user and the exit market maker over a fresh split-key address $J' = U' + M'$, paying the 25 bps protocol fee to the on-chain treasury. Full equations and state machines are in [`docs/SPEC.md`](docs/SPEC.md) and [`docs/notes/`](docs/notes/) ([`skas-s1.md`](docs/notes/skas-s1.md), [`skas-s2.md`](docs/notes/skas-s2.md)).

## By the numbers

Measured values from [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) and [`docs/AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md).

| Metric | Measured value | Source |
| --- | --- | --- |
| Circuit constraints (`vault_universal` / all 5 circuits) | `22,240` reduced R1CS (`7,920–22,240` across all 5) | [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) |
| Proof size (on-chain Groth16 / off-chain SKAS DLEQ) | `128` bytes / `60,000` bytes | [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) |
| Proving time in browser (`vault_universal` + pool / DLEQ) | `4,338–4,496` ms + `218` ms (`crossOriginIsolated=true`) / `105` ms prove, `105` ms verify | [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) |
| Compute units per private payment (mainnet) | `252,369–252,899` total CU (`144,415–144,945` SPR pool CPI + `107,954` vault overhead) | [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) |
| Cost per private payment (mainnet) | `5,000` lamports base fee + `10,000` lamports SPR tree fee (paid by fee relay; `0` from private notes) | [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) |
| Lines of code in audit scope | `4,702` LOC primary scope (`3,051` LOC separate off-chain service scope) | [`docs/AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md) |

## What an observer sees

B2 publishes what leaks as well as what is hidden; the table below covers the public-chain observer model (Model A), and [`docs/PRIVACY.md`](docs/PRIVACY.md) covers the combined infrastructure model, mainnet measurements, and how volume affects public payouts.

| Flow | Sender | Recipient | Amount | Timing | What links them |
| --- | --- | --- | --- | --- | --- |
| **Payment inside B2** | Hidden (shared fee relay signs as fee payer) | Hidden (encrypted to recipient viewing key) | Hidden inside SPR commitment | Public slot and block time | Nothing on-chain in proofs or payloads; close timing on a quiet pool remains a hint, and the sender sees when its own output is subsequently spent |
| **Add funds or pay a B2 address** | Public funding address (source account or $J$ funder) | Hidden (`b2:` claim encrypted in vault output) | Public SOL deposit amount | Public deposit slot and (for SKAS) delayed sweep of $J$ to the entry market maker's collection wallet | Direct shield ties funding address and amount to the shield tx; SKAS entry ties funding address and amount to $J$, while the lock claim inside the pool has no visible link to $J$ |
| **Send to a public Solana address** | Public funding address (entry $J$ funder) | Public destination address (swept from $J'$) | Public entry $a$ and public exit payouts $\{p_i\}$ | Public entry slot and exit part slots (`fast`: immediate; `standard`: 20–90 min; `maximum`: 1–3 days) | On low volume: fixed entry market maker collection wallet, fixed exit market maker hot wallets and public rebalancing, exact fee/spread sum conservation, and multi-part payouts converging on one destination address |

## What B2 does

- Shields SOL through the vault program (`E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6`) into notes owned by the shared vault PDA (`H1i7Fpy9LydKCLScP9YYwUfpnfa6Cxf7Z4Dzpfrc5U22`) in SPR tree 0 (`777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor`).
- Sends private vault-to-vault payments to reusable `b2:` addresses through one universal Groth16 circuit (`vault_universal`) via a stateless fee relay, with identical on-chain shape across 1-input transfers, 2-input transfers, and SKAS lock spends.
- Adds funds to a B2 wallet or pays any `b2:` address from an external Solana wallet via an entry-only SKAS swap where the entry market maker sees only a single-use lock viewing key and never the `b2:` address.
- Exchanges public SOL and private vault notes atomically via SKAS (split-key atomic settlement) using split-key Ed25519 addresses ($J = U + M$), cross-group DLEQ proofs, and in-circuit forced reveals.
- Syncs wallet state locally from sha256-pinned snapshots and delta chunks without querying an external note indexer.

## Status

**Status:** Mainnet beta (adjustable on-chain shield limits via `SET_LIMITS`, currently 25 SOL per shield and 500 SOL total), single-party Groth16 proving-key setup, and B2 operates both market makers (entry market maker and exit market maker) in the launch phase.

## Security roadmap

**Done**

- ✅ Open source under Apache-2.0 ([`LICENSE`](LICENSE))
- ✅ Build reproduced and matched to the mainnet program, byte for byte, checked in CI ([`docs/VERIFY.md`](docs/VERIFY.md); [verify it yourself](#verify-the-build))
- ✅ Deposit limits enforced on-chain, adjustable with `SET_LIMITS` ([`docs/AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md), [`state.rs`](programs/vault/program/src/state.rs), [`config.rs`](programs/vault/program/src/config.rs))
- ✅ Audit scope published ([`docs/AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md))
- ✅ Privacy model and blind-test protocol published ([`docs/PRIVACY.md`](docs/PRIVACY.md#6-blind-test-protocol))
- ✅ Bug bounty for the vault program, circuits and SKAS cryptography ([`SECURITY.md`](SECURITY.md#bug-bounty))

**Next**

- ⏳ Multi-party Groth16 proving-key (trusted setup) ceremony; today the setup is single-party ([`docs/SETUP.md`](docs/SETUP.md), [`docs/PRODUCTION_GATES.md`](docs/PRODUCTION_GATES.md))
- ⏳ Multisig with a timelock (or hardware custody) for the upgrade authority; today it is one key held by the team ([`docs/AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md), [`docs/PRODUCTION_GATES.md`](docs/PRODUCTION_GATES.md), [`ROADMAP.md`](ROADMAP.md))
- ⏳ Independent security audit of the published scope ([`docs/AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md))
- ⏳ Formal security proofs for the cross-group DLEQ and forced-reveal composition ([`docs/SPEC.md`](docs/SPEC.md))
- ⏳ Independent market maker operators for the entry market maker and exit market maker; B2 operates both in the launch phase ([`docs/PRIVACY.md`](docs/PRIVACY.md))
- ⏳ Container-based reproducible build; today macOS arm64 reproduces the mainnet binary ([`docs/VERIFY.md`](docs/VERIFY.md))

## Verify the build

Rebuild the mainnet vault program (`E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6`) from source on macOS arm64 with Agave platform-tools `v1.54` and compare its SHA-256 (full steps and on-chain dump comparison in [`docs/VERIFY.md`](docs/VERIFY.md)):

```bash
cd programs/vault
unset RUSTFLAGS && cargo build-sbf --tools-version v1.54 --manifest-path program/Cargo.toml -- --features bpf-entrypoint,mainnet
shasum -a 256 target/deploy/vault_program.so
```

Expected SHA-256 on macOS arm64 (130,056 bytes):

```text
ffe568796a855c0cf03976fd4c097540ee0117bfb36ace1e2bcacdd18c790bc3
```

**Verify it yourself:** [`scripts/verify-mainnet.sh`](scripts/verify-mainnet.sh) rebuilds the program, dumps the deployed one from mainnet with the Solana CLI, and prints both SHA-256 hashes and `MATCH` or `DIFFERENT`:

```bash
bash scripts/verify-mainnet.sh
```

## Quick start

Requires Node.js >= 24, `pnpm` 10.30, Rust (`rustup`), and Solana CLI (`cargo-build-sbf`). No `.env` file is required.

```bash
pnpm install --frozen-lockfile
bash scripts/build-vault.sh
pnpm test:quick
```

To pay a `b2:` address from a private balance with the SDK, see [`examples/pay-b2-address.ts`](examples/pay-b2-address.ts).

## Repository map

- `programs/vault/` — Solana Pinocchio vault program, five Xark Groth16 circuits, native prover (`prover/`), WebAssembly prover (`prover-wasm/`), setup tool (`setup/`), and verified Cargo patch (`patches/spr-merkle-tree/`).
- `packages/core/` — Core wallet SDK (`b2-core`): key derivation, `b2:` requests, local tree mirror, version 2 snapshots, and vault transaction builders.
- `packages/settlement-crypto/` — Pure TypeScript SKAS cryptography (`b2-settlement-crypto`): Ed25519/BabyJubjub shares, 60 KB cross-group DLEQ proofs, split-key signing, forced reveals, and lock hashes.
- `packages/settlement-client/` — SKAS move state machine (`b2-settlement-client`): entry/exit orchestration, entry-only deposits and `b2:` payments, part scheduling, and stateless recovery codes.
- `apps/web/` — Browser web wallet (Cloudflare Pages + Web Worker proving + `/feed/` Pages Function).
- `apps/mm/` — SKAS market maker HTTP service (`entry`, `exit`, or `both`), SQLite AES-256-GCM store, rebalancing, and circuit breaker.
- `apps/relay/` — Stateless Cloudflare Worker fee relay with Durable Object rate/budget ledger.
- `apps/feed/` — Scheduled Cloudflare Worker publishing sha256-pinned SPR tree-0 delta chunks to R2.
- `apps/desktop/` — Shared wallet renderer markup, stylesheets, bridge types, and SIL OFL-1.1 fonts imported by `apps/web/`, alongside the Electron desktop shell (see [`apps/desktop/README.md`](apps/desktop/README.md)).
- `web/` — Minimal Vite browser harness used by `pnpm test:quick` (`scripts/build-web.sh`) to compile `vault-prover-wasm` and verify browser shims for `b2-core` (see [`web/README.md`](web/README.md)).
- `examples/` — Short SDK examples ([`pay-b2-address.ts`](examples/pay-b2-address.ts)).
- `scripts/` and `tests/` — Build scripts, anonymity/rename/patch checks, unit tests, vault Rust tests, and localnet/mainnet-fake test suites.
- `docs/` — [`SPEC.md`](docs/SPEC.md), [`ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`CIRCUITS.md`](docs/CIRCUITS.md), [`PRIVACY.md`](docs/PRIVACY.md), [`BENCHMARKS.md`](docs/BENCHMARKS.md), [`VERIFY.md`](docs/VERIFY.md), [`AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md), [`THREAT_MODEL.md`](docs/THREAT_MODEL.md), [`PRODUCTION_GATES.md`](docs/PRODUCTION_GATES.md), [`SETUP.md`](docs/SETUP.md), [`SNAPSHOT_FORMAT.md`](docs/SNAPSHOT_FORMAT.md), and [`notes/`](docs/notes/). Also [`CONTRIBUTING.md`](CONTRIBUTING.md), [`ROADMAP.md`](ROADMAP.md), and [`CHANGELOG.md`](CHANGELOG.md).

## Security

Do not report security vulnerabilities in public issues or pull requests. Follow [`SECURITY.md`](SECURITY.md) to submit reports through GitHub Private Vulnerability Reporting; valid reports on the vault program, the circuits and the SKAS cryptography are paid in SOL ([bug bounty](SECURITY.md#bug-bounty)).

## Licence

Licensed under the [Apache License 2.0](LICENSE). The three bundled font files in `apps/desktop/src/renderer/public/fonts/` — **Geist** (`Geist-Variable.woff2`), **Geist Mono** (`GeistMono-Variable.woff2`), and **Terminal Grotesque** (`terminal-grotesque.otf`) — are licensed under the **SIL Open Font License 1.1** (see [`Geist-OFL.txt`](apps/desktop/src/renderer/public/fonts/Geist-OFL.txt), [`TerminalGrotesque-OFL.txt`](apps/desktop/src/renderer/public/fonts/TerminalGrotesque-OFL.txt), and [`THIRD-PARTY-NOTICES.txt`](apps/desktop/src/renderer/public/fonts/THIRD-PARTY-NOTICES.txt) beside the font files). Upstream derivations in `programs/vault/` are noted in [`programs/vault/NOTICE.md`](programs/vault/NOTICE.md).
