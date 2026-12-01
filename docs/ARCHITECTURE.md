# Architecture

B2 is a Solana privacy protocol composed of an on-chain vault program over Solana Privacy Rings (SPR), five BN254 Groth16 circuits, three TypeScript core libraries, a browser web wallet, a market maker daemon, a fee relay Worker, and a delta-feed Worker.

## Components and data retention

| Component | Path | Responsibility | Data stored | Retention |
| --- | --- | --- | --- | --- |
| **Vault program** | `programs/vault/program/` | On-chain Solana Pinocchio program (`E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6`). Verifies Groth16 proofs, checks account lists and `slot_bound <= Clock.slot`, enforces adjustable pool limits (`state.rs`, `config.rs` via `SET_LIMITS` tag 5) and `treasury_owner` (`config.rs`), and CPIs into SPR `transact` signed by `VAULT_PDA`. | Two PDAs: `STATE_PDA` (16 bytes: version, bump, total lamports) and `CONFIG_PDA` (v1: 40 bytes; v2 after `SET_LIMITS`: 56 bytes holding version, bump, `treasury_owner` at `8..40`, `max_shield_lamports` at `40..48`, `max_total_lamports` at `48..56`). Notes and nullifiers live in SPR tree 0 (`777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor`). | Permanent on-chain state |
| **Circuits & prover** | `programs/vault/program/src/circuits/`, `programs/vault/prover/`, `programs/vault/prover-wasm/` | Five Xark Groth16 circuits (`deposit`, `release`, `shield`, `unshield`, `vault_universal`), compiled to native (`vault-prover`) and WebAssembly (`vault-prover-wasm`) helpers plus local Merkle tree mirror and snapshot encoder. | Stateless per invocation; reads circuit `.xbc`/`.bin` artifacts and caller-supplied tree cache. | Ephemeral (process/WASM memory) |
| **Core SDK (`b2-core`)** | `packages/core/` | Key derivation (BIP39 / SLIP-0010, viewing keys, vault secrets), `b2:` payment requests and reusable addresses, local tree mirror (`mirror.ts`), version 2 snapshots (`websnapshot2.ts`), local note scanning without an indexer (`localsync.ts`), and vault transaction builders. | Caller-provided `StateStore` (synced notes, pending txs) and `TransactionCache` (public tree transactions and mirror checkpoint). | Controlled by host app |
| **SKAS crypto (`b2-settlement-crypto`)** | `packages/settlement-crypto/` | Pure TypeScript Ed25519/BabyJubjub share derivation, 60 KB cross-group DLEQ prover/verifier, split-key address $J = U + M$ and scalar signing, forced reveal encryption/decryption, lock hashes, and SPR lock nullifiers. No network or Node APIs. | None (pure functions). | None |
| **SKAS client (`b2-settlement-client`)** | `packages/settlement-client/` | Orchestrates full SKAS moves (`move.ts`), entry-only deposits into own wallet (`deposit.ts`), entry-only payments to a `b2:` address (`b2Destination` in `move.ts`; `MM1` sees only a single-use lock viewing key and one-time key `R`, never the `b2:` address), exit part planning (`plan.ts`), and stateless recovery codes (`code.ts`). Separates `entryConn` and `exitConn` RPCs. | None internally; recovery codes (`b2move1` / `b2move2`) are persisted by the host UI. | Controlled by host app |
| **Web wallet (`b2-web`)** | `apps/web/` | Static browser app served via Cloudflare Pages. Runs `b2-core`, `b2-settlement-client` (`move-runner.ts` and `deposit-runner.ts`), `vault-prover-wasm`, and `@heliuslabs/spr-web-prover` inside a Web Worker (`worker.ts`). Verifies sha256 pins of all circuit, WASM, and snapshot files at boot (`pins.ts`). | Browser IndexedDB `b2-wallet` (`apps/web/src/db.ts`): `meta` (Argon2id + AES-256-GCM encrypted keystore, active `send-privately` move code), `state` (AES-256-GCM encrypted notes/history and pending deposit indices), `transactions` and `mirror` (unencrypted public chain cache). | Keystore & state persist until user clears/switches wallet; active `send-privately` record deleted on move completion or cancellation (`apps/web/src/move-runner.ts`) |
| **Market maker (`b2-mm`)** | `apps/mm/` | HTTP service (`MM_ROLE` = `entry`, `exit`, or `both`) running SKAS sessions, dual-RPC finality checks, background watcher (refunds, sweeps, recoveries, note merging), public/private rebalancing (`ops.ts`), and a net-worth circuit breaker (`service.ts`). | SQLite database (`apps/mm/src/store.ts`): `sealed_sessions` (AES-256-GCM encrypted session records; plaintext side, state, lamports, timestamp), `fee_ledger` (AES-256-GCM encrypted fee openings), `ops_state` (rebalance/breaker state), `counters`. In-memory per-IP rate-limit counters keyed by salted SHA-256 hash. File cache (`MM_CHAIN_CACHE_DIR`) of public tree transactions. | `sealed_sessions` pruned after `MM_RETENTION_DAYS` (default 7 days) once terminal; `fee_ledger` retained permanently; in-memory IP rate-limit buckets expire per minute |
| **Fee relay (`b2-relay`)** | `apps/relay/` | Cloudflare Worker (`GET /v1/info`, `POST /v1/submit`). Validates that submitted transactions call only the configured vault program, simulates fee cost, enforces per-IP and 24-hour fee caps, signs as fee payer, and submits to RPC. No logging (`apps/relay/src/index.ts`). | Cloudflare Durable Object `Ledger` (`apps/relay/src/ledger.ts`): `ip:<salted-sha256>` (submission timestamps) and `spend:<15min-bucket>` (reserved lamports). | `ip:*` entries swept after 1 hour; `spend:*` buckets swept after 24 hours (96 × 15-min buckets) |
| **Delta feed (`b2-feed`)** | `apps/feed/` | Cloudflare Worker on a 10-minute cron (`apps/feed/wrangler.toml`). Fetches up to 40 new SPR tree-0 transactions per run, writes gzipped canonical chunks and a sha256-pinned `manifest.json` to R2 (`b2-feed`), merges finished UTC days, and serves them via `apps/web/functions/feed/[[path]].ts`. | Public tree-0 transactions in Cloudflare R2 (`feed/base.json`, `feed/manifest.json`, `feed/chunks/*.bin.gz`). No user data or IP addresses. | Retained in R2 from the deployed snapshot base forward |

Two further directories are kept for build and test use, documented in [`apps/desktop/README.md`](../apps/desktop/README.md) (shared renderer UI imported by `apps/web`) and [`web/README.md`](../web/README.md) (browser WASM test harness).

---

## Sequence diagrams

### 1. Payment inside B2 (private vault-to-vault transfer)

```mermaid
sequenceDiagram
    participant Alice as Alice (Web Worker)
    participant Relay as Fee Relay (b2-relay)
    participant Chain as Solana (Vault + SPR)
    participant Feed as Delta Feed / RPC
    participant Bob as Bob (Web Worker)

    Bob-->>Alice: Shares b2: reusable address (viewing pubkey + claim)
    Alice->>Alice: Select 1 or 2 vault notes (pad slot B with dummy if 1)
    Alice->>Alice: Generate vault_universal proof (PATH_TRANSFER, random reveal) + SPR 2_2 proof
    Alice->>Relay: POST /v1/submit (unsigned fee-payer tx)
    Relay->>Relay: Verify vault-only tx, rate limit, simulated cost <= cap
    Relay->>Chain: Sign as fee payer and sendTransaction
    Chain->>Chain: Verify vault_universal + SPR proof, insert 2 nullifiers & 2 encrypted outputs
    Relay-->>Alice: Return tx signature
    Feed->>Chain: Cron fetches new tree-0 tx and appends to R2 chunk
    Bob->>Feed: Fetch delta chunks (verify sha256) + RPC tail
    Bob->>Bob: Trial-decrypt output with viewing key, verify commitment & claim
```

### 2. SKAS entry (public SOL $\to$ private vault note)

```mermaid
sequenceDiagram
    participant User as User (Client)
    participant MM1 as Entry MM (MM1)
    participant Relay as Fee Relay
    participant Chain as Solana (Vault + SPR)

    User->>MM1: POST /quote (sessionId, side=entry, amount a)
    MM1-->>User: Quote (v, T1, T2, M_ed, M_bj, P_m, DLEQ(m), W)
    User->>User: Verify DLEQ(m) and quote math, derive u and J = U + M
    User->>MM1: POST /session (U_ed, U_bj, P_u, DLEQ(u), lockViewingSecret)
    MM1-->>User: Confirm J = U + M
    User->>MM1: POST /lock (sessionId)
    MM1->>Chain: Create vault lock note of value v (claim = lock_owner)
    MM1-->>User: Return lock opening + tx signature
    User->>Chain: Read tx at finalized, verify vault program, value v, commitment
    User->>Chain: Send exact public amount a to split-key address J
    MM1->>Chain: Confirm balance(J) >= a finalized (on both RPCs)
    User->>MM1: POST /authorize (sessionId)
    MM1-->>User: Return authorization code w
    User->>Relay: Submit vault_universal PATH_CLAIM (reveals u encrypted to P_m)
    Relay->>Chain: Sign as fee payer and broadcast
    MM1->>Chain: Detect lock nullifier, read reveal, decrypt u
    MM1->>Chain: Compute x = (u + m) mod L, after random delay sweep J to MM_SWEEP_TO
```

### 3. SKAS exit (private vault note $\to$ public SOL, per part)

```mermaid
sequenceDiagram
    participant User as User (Client)
    participant MM2 as Exit MM (MM2)
    participant Relay as Fee Relay
    participant Chain as Solana (Vault + SPR)

    User->>MM2: POST /quote (sessionId, side=exit, lock value v)
    MM2-->>User: Quote (fee 25 bps, spread, payout, T1, T2, M'_ed, M'_bj, P'_m, DLEQ(m'))
    User->>User: Verify DLEQ(m'), derive u', J' = U' + M', and code w'
    User->>MM2: POST /session (U'_ed, U'_bj, P'_u, DLEQ(u'), lockViewingSecret)
    MM2-->>User: Confirm J' = U' + M'
    User->>Relay: Submit vault_universal PATH_TRANSFER creating lock note v (fee_bps = 25)
    Relay->>Chain: Sign as fee payer and broadcast
    User->>MM2: POST /lock (sessionId, opening + signature)
    MM2->>Chain: Verify lock note finalized (exact terms, value v, fee_bps = 25)
    MM2->>Chain: Fund J' from hot wallet with payout + 5,000 lamports
    User->>Chain: Confirm balance(J') >= payout + 5,000
    User->>MM2: POST /authorize (sessionId, code w')
    MM2->>Chain: Submit vault_universal PATH_CLAIM (pays treasury fee, reveals m' to P'_u)
    User->>Chain: Detect lock nullifier, read reveal, decrypt m'
    User->>User: Compute x' = (u' + m') mod L, sign J' to destination tx locally
    User->>MM2: POST /broadcast (sessionId, signed sweep tx)
    MM2->>Chain: Broadcast signed sweep tx to destination
```
