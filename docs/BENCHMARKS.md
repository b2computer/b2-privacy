# Benchmarks

Every value below is a **measured** figure from the repository's benchmark scripts or from mainnet transaction logs. None is extrapolated.

## 1. Circuit constraint counts

Source: `zolana zk compile` output (`programs/vault/target/zk/vault-program/*/metadata.json`). Reproduce with `bash scripts/build-vault.sh`.

| Circuit | Reduced R1CS constraints | QAP domain size | On-chain public inputs |
| --- | ---: | ---: | ---: |
| `vault_universal` | 22,240 | 32,768 | 1 (`public_hash`) |
| `deposit` | 15,190 | 16,384 | 1 (`public_hash`) |
| `unshield` | 9,616 | 16,384 | 1 (`public_hash`) |
| `release` | 8,420 | 16,384 | 1 (`public_hash`) |
| `shield` | 7,920 | 8,192 | 1 (`public_hash`) |

---

## 2. Proving time (native and browser)

### Vault Groth16 proofs (native `vault-prover` vs. browser `vault-prover-wasm`)

- **Native source**: S1 localnet benchmark (`scripts/s1-measure.ts`, `B2_S1_MODE=universal`, 5 runs per shape on Apple Silicon).
- **Browser source**: S1 headless Chromium benchmark (`scripts/s1-measure-web.ts`, 3 runs per shape, single-threaded WASM, with and without `crossOriginIsolated`) and web app end-to-end proof log (`B2_WEB_PROVE_LOG`).

| Operation / Circuit | Native vault proof (median, 5 runs) | Native SPR pool proof | Browser vault proof (`crossOriginIsolated=true`, median of 3) | Browser vault proof (`crossOriginIsolated=false`, median of 3) | Browser SPR pool proof (`crossOriginIsolated=true` / `false`) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `vault_universal` (transfer, 1 note + dummy) | 1,532.9 ms | 492 ms | 4,496 ms | 4,351 ms | 218 ms / 1,069 ms |
| `vault_universal` (transfer, 2 notes) | 1,546.3 ms | 226 ms | 4,338 ms | 4,318 ms | — |
| `vault_universal` (SKAS lock `CLAIM`) | 1,533.6 ms | 233 ms | 4,445 ms | 4,424 ms | — |
| `unshield` (with 25 bps fee) | 1,036.7 ms | 143 ms | 3,122 ms (1 run, web app) | — | 172 ms / — |
| `shield` (web app, 1 run) | 1,043.7 ms (localnet) | 153 ms (localnet) | 3,210 ms | — | 170 ms / — |

### Cross-group DLEQ proofs (`packages/settlement-crypto`)

- **Node source**: `scripts/s2-measure.ts` (Node v25.6.1, 1 cold run + 10 warm runs).
- **Browser source**: `apps/web/tests/settlement-worker.test.ts` (Chromium module worker, 3 runs).

| Metric | Node (cold / warm median of 10) | Browser worker (median of 3) |
| --- | ---: | ---: |
| DLEQ prove | 502 ms / 332 ms | 105 ms (runs: 114, 95, 105 ms) |
| DLEQ verify | 422 ms / 438 ms | 105 ms (runs: 105, 103, 108 ms) |

---

## 3. Proof, instruction, and transaction sizes

Source: `packages/core/src/vault/layout.ts`, `packages/settlement-crypto/src/dleq.ts`, and `scripts/s1-measure.ts` (`B2_S1_MODE=universal`).

| Artifact / Transaction | Size (bytes) | Notes |
| --- | ---: | --- |
| Vault Groth16 `CompressedProof` | 128 | `a` (32 B) + `b` (64 B) + `c` (32 B) |
| SKAS forced reveal (`TransferArgs.reveal`) | 64 | Packed BabyJubjub `R` (32 B) + `c` (32 B BE) |
| SKAS cross-group DLEQ proof (off-chain HTTP) | 60,000 | 250 bits × 240 bytes/bit (`DLEQ_PROOF_BYTES`) |
| `vault_universal` instruction data (all paths) | 1,083 | Identical across 1-note transfer, 2-note transfer, `CLAIM`, `LATE CLAIM`, `REFUND` |
| `vault_universal` compiled message size | 1,427 | 10 accounts, `transfer_confidential_2_2` |
| `unshield` instruction data | 987 | 11 accounts, `transfer_confidential_1_2` |
| `unshield` compiled message size | 1,364 | Includes public withdrawal settlement leg + `CONFIG_PDA` |

---

## 4. Compute units (vault program and SPR pool program)

### Mainnet measured compute units (in-pool payments)

Source: On-chain `logMessages` of three mainnet vault transactions: a shield followed by two relayed private payments.

| Mainnet transaction | Vault program total CU (incl. SPR CPI) | SPR pool program CPI CU | Vault overhead (total − SPR) |
| --- | ---: | ---: | ---: |
| Shield | 252,565 | 143,571 (143,523 + 48) | 108,994 |
| Private payment 1 | 252,369 | 144,415 (144,367 + 48) | 107,954 |
| Private payment 2 | 252,899 | 144,945 (144,897 + 48) | 107,954 |

### Localnet S1 compute units (`scripts/s1-measure.ts`, `B2_S1_MODE=universal`)

| Shape | Total compute units | Accounts |
| --- | ---: | ---: |
| `vault_universal` (transfer, 1 note) | 250,557 | 10 |
| `vault_universal` (transfer, 2 notes) | 251,804 | 10 |
| `vault_universal` (SKAS lock `CLAIM`) | 250,188 | 10 |
| `unshield` (with 25 bps fee) | 252,008 | 11 |

---

## 5. Per-transaction cost

Source: Mainnet transaction logs (`fee` field), `docs/notes/skas-s1.md` (section 5), and localnet cost measurements (`tests/localnet/milestone6.test.ts`).

| Operation | Solana base fee (lamports) | SPR tree fee (lamports) | Protocol fee | Notes |
| --- | ---: | ---: | --- | --- |
| Mainnet shield (SOL, 1 signer) | 5,000 | 10,000 | 0 | Paid by user's public source account (`payFeeFromSource: true`) |
| Mainnet private `TRANSFER` (relayed) | 5,000 | 10,000 | 0 | Paid by fee relay (`apps/relay/`); 0 cost to user's private notes |
| Mainnet `unshield` (SOL) | 5,000 | 10,000 | 25 bps (`ceil(payout * 25 / 10000)`) | Network + pool fee paid by relay; protocol fee paid to `treasury_owner` note |
| Mainnet SKAS entry (`MM1`) | 5,000 (sweep) + relay/MM tx fees | 10,000 per vault tx | 0 | User pays `MM1` spread (default 7.5 bps, min 150,000 lamports) |
| Mainnet SKAS exit (`MM2`, per part) | 5,000 (`SWEEP_FEE` in $J'$) | 10,000 per vault tx | 25 bps (`ceil(v * 25 / 10000)`) | User pays protocol fee + `MM2` spread (default 7.5 bps, min 150,000 lamports) + `SWEEP_FEE` |
| Localnet reference (SOL transfer) | 5,000 | 5,000 (localnet tree schedule) | 0 | SPL token unshield to a new ATA adds 2,039,280 lamports ATA rent |

---

## 6. Sync and unlock times

| Scenario | Measured wall time | RPC requests | Source / Reproducer |
| --- | ---: | ---: | --- |
| Mainnet initial wallet sync from snapshot + incremental tail | 28.8 s | — | Desktop app on mainnet, after the snapshot download |
| Mainnet warm wallet sync (3 wallets after snapshot import) | 771 ms, 800 ms, 920 ms | Incremental catch-up | `B2Wallet.syncAll()` on mainnet after a snapshot import |
| Localnet mirror full replay from genesis (1,041 txs) | 2,627 ms | 1,044 | Mirror benchmark (`tests/localnet/milestone8.test.ts`) |
| Localnet snapshot import at tip (1,041 txs, 2.11 MB file) | 1,896 ms | 2 | Mirror benchmark (`tests/localnet/milestone8.test.ts`) |
| Localnet snapshot import + 100 new transactions | 1,913 ms | 102 | Mirror benchmark (`tests/localnet/milestone8.test.ts`) |
| Packaged desktop wallet unlock to ready balance (5 runs) | 9.65 s median (range 9.52–9.73 s) | Localnet | Unlock benchmark (`apps/desktop/tests/milestone11.test.ts`) |

---

## 7. How to reproduce locally

```bash
pnpm install --frozen-lockfile
bash scripts/build-vault.sh

# Native vault_universal & unshield constraint counts, prove times, CU, and sizes (requires localnet):
bash scripts/localnet.sh start
B2_S1_MODE=universal node --experimental-transform-types --import ./scripts/resolve-ts.mjs scripts/s1-measure.ts

# Node DLEQ prove/verify timings (no localnet needed):
node --experimental-transform-types --import ./scripts/resolve-ts.mjs scripts/s2-measure.ts

# Browser DLEQ worker timings:
pnpm exec vitest run --config apps/web/vitest.config.ts apps/web/tests/settlement-worker.test.ts
```
