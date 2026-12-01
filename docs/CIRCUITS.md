# Circuits

The B2 vault program uses five BN254 Groth16 circuits compiled with Xark 0.3.1 (`xark-groth16`) and verified on-chain via `groth16-solana 0.3.1` (`programs/vault/Cargo.toml`). Each vault circuit wraps an SPR `ConfidentialTransaction` whose single on-chain Groth16 public input is `public_hash = Poseidon(public fields..., private_tx_hash)`, binding the vault proof to the accompanying SPR pool proof.

## Circuit inventory

Constraint counts and QAP domain sizes come directly from compiling `programs/vault/program` with `zolana zk compile` (`programs/vault/target/zk/vault-program/*/metadata.json`).

| Circuit | Source | R1CS constraints (reduced) | QAP domain | Public input fields (hashed with `private_tx_hash`) | Mainnet verifying key |
| --- | --- | ---: | ---: | --- | --- |
| `vault_universal` | `programs/vault/program/src/circuits/universal.rs` | 22,240 | 32,768 | 10 fields: `vault_owner_hash`, `payment_r_lo`, `payment_r_hi`, `change_r_lo`, `change_r_hi`, `reveal_r_lo`, `reveal_r_hi`, `reveal_c`, `slot_bound`, `treasury_owner` | `programs/vault/program/src/verifier/mainnet/vault_universal.vk.rs` |
| `deposit` | `programs/vault/program/src/circuits/deposit.rs` | 15,190 | 16,384 | 4 fields: `vault_owner` (shielded address hash), `depositor_identity`, `vault_r_lo`, `vault_r_hi` | `programs/vault/program/src/verifier/mainnet/deposit.vk.rs` |
| `unshield` | `programs/vault/program/src/circuits/unshield.rs` | 9,616 | 16,384 | 6 fields: `vault_owner_hash`, `fee_r_lo`, `fee_r_hi`, `change_r_lo`, `change_r_hi`, `treasury_owner` | `programs/vault/program/src/verifier/mainnet/unshield.vk.rs` |
| `release` | `programs/vault/program/src/circuits/release.rs` | 8,420 | 16,384 | 3 fields: `vault_owner_hash`, `change_r_lo`, `change_r_hi` | `programs/vault/program/src/verifier/mainnet/release.vk.rs` |
| `shield` | `programs/vault/program/src/circuits/shield.rs` | 7,920 | 8,192 | 5 fields: `vault_owner_hash`, `zero_r_lo`, `zero_r_hi`, `vault_r_lo`, `vault_r_hi` | `programs/vault/program/src/verifier/mainnet/shield.vk.rs` |

### First-beta `mainnet-beta` circuits (pre-SKAS)

The repository retains earlier `mainnet-beta` verifying keys (`programs/vault/program/src/verifier/mainnet_beta/`) and circuit sources (`transfer_beta.rs`, `unshield_beta.rs`) behind `--features mainnet-beta` for upgrade-rehearsal tests (`scripts/upgrade-rehearsal.sh`). The live mainnet program (`E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6`, built with `--features bpf-entrypoint,mainnet`) does not include `transfer1` or `transfer2`; it runs the five circuits listed in the table above.

---

## What each circuit enforces

### 1. `vault_universal` (`programs/vault/program/src/circuits/universal.rs`)
- **Purpose**: Every private vault-to-vault spend—ordinary 1-input or 2-input transfers and all three SKAS lock-spend paths (`CLAIM`, `LATE CLAIM`, `REFUND`)—uses this single circuit so all private transactions share one shape (`transfer_confidential_2_2`, 2 vault outputs, 64-byte reveal, `slot_bound`).
- **Constraints enforced**:
  - `private.vault_owner.hash() == vault_owner_hash`, and `path <= 3`.
  - **Slot A**: Must be owned by `vault_owner_hash`. If `path == 0` (`TRANSFER`), `Poseidon(TAG_CLAIM, secret_a) == input_a.claim`; otherwise `lock_owner(lock) == input_a.claim` (`programs/vault/program/src/circuits/lock.rs`).
  - **Slot B**: Either a second distinct vault note (`a_spent != b_spent`) with `Poseidon(TAG_CLAIM, secret_b) == input_b.claim`, or an SPR dummy input (`DUMMY_DOMAIN`). On lock paths (`path != 0`), slot B must be a dummy.
  - **Value conservation**: `input_a + input_b` moves into `change`, `payment_amount` moves from `change` to `payment`, and `change.amount() == change_amount`, all in `input_a.asset()`.
  - **Lock paths (`path ∈ {1, 2, 3}`)**:
    - `lock.fee_bps ∈ {0, 25}`.
    - `mul_base(share) == expected_share` (`S_c` on `CLAIM`/`LATE CLAIM`, `S_r` on `REFUND`) using 250-bit windowed BabyJubjub scalar multiplication (`programs/vault/program/src/circuits/babyjub.rs`).
    - Forced reveal: `compress(mul_base(nonce)) == (reveal_r_lo, reveal_r_hi)` and `share + Poseidon((nonce · P).x, (nonce · P).y) == reveal_c`.
    - `CLAIM` (`path == 1`): `Poseidon(code) == lock.code_hash`.
    - `LATE CLAIM` (`path == 2`): `lock.late_claim_slot != 0` and `slot_bound >= lock.late_claim_slot` (64-bit comparison).
    - Fee check on `CLAIM` and `LATE CLAIM` when `lock.fee_bps != 0`: `change_claim == treasury_owner` and `change_amount * 10000 >= lock_value * lock.fee_bps` (80-bit comparison).
    - `REFUND` (`path == 3`): `slot_bound >= lock.refund_slot`, `payment_claim == lock.refund_owner`, and `payment_amount == lock_value`.

### 2. `deposit` (`programs/vault/program/src/circuits/deposit.rs`)
- **Purpose**: Move 1 to 4 existing SPR shielded notes owned by a depositor signer into one vault UTXO plus a change note (kept even when zero).
- **Constraints enforced**: `amount != 0`; input UTXOs belong to `depositor_identity`; vault output carries `vault_owner`, input asset, `amount`, and private `claim`; `vault_r_lo`/`vault_r_hi` are bound in `public_hash`. (Note: the mainnet capped entrypoint `state::process_capped_deposit_ix` rejects private `deposit` transactions without a public SOL deposit leg; `programs/vault/program/src/state.rs`.)

### 3. `shield` (`programs/vault/program/src/circuits/shield.rs`)
- **Purpose**: Shield public SOL (or an SPL token on localnet) straight from a public account into a vault UTXO without spending a prior shielded note.
- **Constraints enforced**: `vault_owner.hash() == vault_owner_hash`; `amount != 0`; reserves a fresh SPR `NewAddress` from `address_seed` (producing one nullifier and seeding output blindings); creates two vault outputs in the deposited asset (a zero-value output and the deposit output with private `claim`); binds both outputs' one-time keys `R` and the public deposit transfer via `ConfidentialTransaction`.

### 4. `release` (`programs/vault/program/src/circuits/release.rs`)
- **Purpose**: Spend one vault UTXO to a private SPR one-time recipient address, returning any remainder as a vault change UTXO.
- **Constraints enforced**: `vault_owner.hash() == vault_owner_hash`; `spend_vault_utxo` checks vault ownership and `Poseidon(TAG_CLAIM, secret) == terms.claim`; `payout_amount != 0`; `payout + change == input` in the same asset; binds `change_r_lo`/`change_r_hi`.

### 5. `unshield` (`programs/vault/program/src/circuits/unshield.rs`)
- **Purpose**: Withdraw part or all of one vault UTXO directly to a public Solana account, paying a 25 bps protocol fee to `treasury_owner`.
- **Constraints enforced**: `vault_owner.hash() == vault_owner_hash`; `spend_vault_utxo` verifies `secret` opens `terms.claim`; `payout_amount != 0`; `fee_amount * 10000 >= payout_amount * 25` (80-bit comparison); output 0 pays `fee_amount` to `treasury_owner`; output 1 holds `change_amount = input - payout_amount - fee_amount`; binds the public withdrawal leg and both outputs' one-time keys `R`.

---

## Proving-key setup (status)

- **Mainnet keys (`programs/vault/program/src/verifier/mainnet/*.vk.rs`)**: Produced by a **single-party setup** run by the B2 team (`programs/vault/setup/` calling `xark_groth16::setup::dev_setup` with `OsRng`; see `docs/SETUP.md`). Every mainnet verifying key file sets `VERIFYINGKEY_INSECURE_TEST_SETUP: bool = true`. If the party that ran the setup kept the toxic waste, they could forge valid Groth16 proofs for arbitrary witness statements. Because of this, the mainnet program enforces on-chain deposit caps of 1 SOL per shield and 25 SOL total (`programs/vault/program/src/state.rs`).
- **Localnet test keys (`programs/vault/program/src/verifier/*.vk.rs`)**: Generated with a fixed deterministic seed (`zolana zk compile --test`) for local testing only. The Rust crate refuses at compile time to combine `--features mainnet` with `--features test-keys` (`programs/vault/program/src/lib.rs`).
- **Ceremony keys (`--features ceremony-keys`)**: Not yet generated; compiling with `--features ceremony-keys` currently triggers a compile-time error pointing to `docs/PRODUCTION_GATES.md`. A public multi-party Powers-of-Tau + Phase-2 ceremony is required before raising or removing the beta caps.
