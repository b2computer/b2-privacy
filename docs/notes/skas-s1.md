# SKAS (split-key atomic settlement) S1: universal vault circuit and lock notes (checkpoint)

Status: **built and measured.** Section 6 resolves the two design conflicts;
section 8 holds the measurements and section 9 what was built and where it
differs from the original design. The `mainnet-beta` build keeps `transfer1`, `transfer2` and the unshield of
docs/SETUP.md, with their keys: vault_universal and the unshield fee are the
localnet (`test-keys`) circuit set.

All references are to this repository's code and to the pinned
`spr-program` / `spr-circuit` / `xark` 0.10.0 / 0.3.1 crates.

## 1. How a vault transaction is proven today

A private vault transaction (`tag::TRANSFER`) carries two proofs:

- the **SPR pool proof** (`transfer_confidential_<inputs>_<outputs>`), inside
  the privacy program's `transact` data, which spends the input UTXOs,
  publishes their nullifiers and creates the output UTXOs;
- the **B2 vault proof** (Groth16, BN254), one of `transfer1` / `transfer2`
  (`programs/vault/program/src/circuits/transfer.rs`), an SPR `ZkProgram`
  whose `ConfidentialTransaction` binds it to the pool proof through
  `private_tx_hash`.

The vault proof has exactly one public input:
`public_hash = Poseidon(public fields…, private_tx_hash)`
(`spr_program::verifier::public_hash`), which the vault program recomputes
from values it knows or reads from the instruction, then verifies.

A vault note is an SPR UTXO owned by the vault PDA whose `utxo_data` is
`VaultTerms { claim }` (`circuits/state.rs`). Its "owner field" in B2 terms is
`claim = Poseidon(TAG_CLAIM, secret)`; spending it proves knowledge of
`secret` (`circuits/spend.rs`). Domains are 8-byte ASCII tags as `u64`:
`TAG_CLAIM = "vltclaim"`.

## 2. vault_universal: inputs and outputs

| | Count | Notes |
| --- | --- | --- |
| Input slots | **2** | Every path. A one-note transfer or a lock spend fills the second slot with an SPR dummy input (`DUMMY_DOMAIN`; the client pads with `preserve_input_slots`), so the pool proof is always `transfer_confidential_2_2` and the transact instruction always lists two inputs. |
| Vault outputs | **2** | TRANSFER: payment, change (as today). CLAIM / LATE CLAIM: output 0 free, output 1 the treasury output when `fee_bps > 0` (else free). REFUND: output 0 to `O_r` with the whole value, output 1 zero-valued. |
| Public legs | 0 | As today. |

Today's `transfer1` (1 input, 7,945 constraints, pool shape 1_2) disappears:
one-note transfers become 2_2 with a dummy, which is what makes every private
transaction the same shape (T10).

## 3. Public input layout

The program hashes these into `public_hash`, in this order (11 values, within
the 12-input limit of `MAX_POSEIDON_INPUTS`):

| # | Field | Source in the program |
| --- | --- | --- |
| 1 | `vault_owner_hash` | constant `VAULT_OWNER_HASH` |
| 2–3 | `payment_r_lo`, `payment_r_hi` | output 0's one-time key R (`key_fields`) |
| 4–5 | `change_r_lo`, `change_r_hi` | output 1's one-time key R |
| 6–7 | `reveal_r_lo`, `reveal_r_hi` | the 32-byte compressed BabyJubjub R, split as bytes 0..16 / 16..32 (a 256-bit encoding does not fit one field element) |
| 8 | `reveal_c` | `c`, 32 bytes big-endian, required `< p` |
| 9 | `slot_bound` | instruction data; the program requires `slot_bound <= Clock.slot` |
| 10 | `treasury_owner` | read from a new config PDA (localnet program; created by an admin instruction) |
| 11 | `private_tx_hash` | the pool proof's, from the transact data (appended by `public_hash`) |

## 4. How the reveal and slot_bound reach the program

Neither goes through the SPR pool proof or its external data: the pool
program's format and circuits are fixed and have no field for them. They go in
the vault instruction's own arguments (`TransferArgs`, ahead of the transact
data), as fixed-size fields: `reveal: [u8; 64]` and `slot_bound: u64`. The
program puts them in the vault proof's public inputs (section 3), so the vault
proof binds them, and `private_tx_hash` ties that proof to the pool proof. They
are in every TRANSFER instruction, so its data length never depends on the path.
The reveal is public: anyone can read it from the transaction; only the holder
of `P_c`'s (or `P_r`'s) secret can unmask it.

## 5. The relay fee today, and across paths

The relay charges nothing: there is no fee field in the
SPR external data or in any vault circuit, the relay is the transaction's fee
payer and pays the network fee and the pool's per-tree fee (10,000 lamports
per send or unshield on mainnet), and the user's notes pay nothing to it.
So "minus the relay fee" in REFUND is minus zero, and every path pays the
relay identically: nothing, with the relay as fee payer and the same account
layout. If a relay fee is added later, it has to be an output rule shared by
all four paths, or the path would show.

## 6. Conflicts, and how they are resolved

**Resolution 6.1: two levels.**

```text
H_c   = Poseidon(S_c.x, S_c.y, P_c.x, P_c.y)
H_r   = Poseidon(S_r.x, S_r.y, P_r.x, P_r.y)
owner = Poseidon(DOMAIN_LOCK, H_c, H_r, W, T1, T2, O_r, fee_bps)
```

Two 4-input hashes and one 8-input hash; `spr-circuit` and
`MAX_POSEIDON_INPUTS` are unchanged.

**Resolution 6.2: SPR's nullifier.** `DOMAIN_LOCK_NF` and its formula are
dropped. A lock note is spent like every other note: the pool publishes its
SPR nullifier `Poseidon(utxo_hash, blinding, 0)`, the same on every path, and
the pool's double-spend check makes a second spend of it fail (T5). Each
party holding the note's opening (its hash and blinding) computes that
nullifier off chain and detects the spend by watching for it.

The analysis that led to them follows.

### 6.1 The lock hash has 14 Poseidon inputs; the repo's Poseidon takes at most 12

The original design defines
`owner = Poseidon(DOMAIN_LOCK, S_c.x, S_c.y, P_c.x, P_c.y, S_r.x, S_r.y, P_r.x, P_r.y, W, T1, T2, O_r, fee_bps)`:
14 inputs. The repo's Poseidon (SPP construction, light-poseidon parameters)
exists for 1–12 inputs only: the circuit gadget's state is at most 13 wide
(`spr_circuit::hash::poseidon` returns `UnsupportedHashArity` above 12), and
`spr_program::MAX_POSEIDON_INPUTS = 12` on the host and in the on-chain
verifier. Adding 13- and 14-input parameters would change `spr-circuit`, a
pinned dependency shared with the pool.

Options (not chosen):

- **A, pack the small fields (12 inputs, one hash).**
  `owner = Poseidon(DOMAIN_LOCK, S_c.x, S_c.y, P_c.x, P_c.y, S_r.x, S_r.y, P_r.x, P_r.y, W, O_r, T1 + 2^64·T2 + 2^128·fee_bps)`.
  T1 and T2 are slots (u64) and fee_bps fits 16 bits, so the packing is
  injective and range-checked in the circuit. Cheapest: one 12-input Poseidon.
- **B, two levels.**
  `owner = Poseidon(DOMAIN_LOCK, Poseidon(S_c.x, S_c.y, P_c.x, P_c.y, S_r.x, S_r.y, P_r.x, P_r.y), W, T1, T2, O_r, fee_bps)`:
  an 8-input and a 7-input hash, every field kept separate.

### 6.2 The lock nullifier is SPR's, not `Poseidon(DOMAIN_LOCK_NF, cm)`

Every input's nullifier is computed and published by the SPR pool proof, not
by the vault: for a vault (PDA-owned) UTXO it is
`Poseidon(utxo_hash, blinding, 0)` (`spr_program::program::utxo::DataUtxo::key`,
and the pool circuit), and the privacy program creates its nullifier PDA. The
vault program keeps no nullifier set of its own, and its proof cannot set or
replace the pool's nullifier. So the original formula cannot be "the"
nullifier of a lock note without either changing the pool (not ours) or adding
a vault-level nullifier account to every private transaction.

The property the original formula is meant to give already holds with SPR's nullifier: a lock
note is one UTXO, and every path that spends it publishes that UTXO's one
nullifier, so after a CLAIM a REFUND fails and the other way round (T5), by
the pool's own double-spend check.

Options (not chosen):

- **A, use SPR's nullifier (no `DOMAIN_LOCK_NF`).** No new state; T5 holds
  through the pool. Recommended.
- **B, add a vault nullifier** `Poseidon(DOMAIN_LOCK_NF, cm)` as a PDA the vault
  program creates. To keep every private transaction identical (T10), every
  TRANSFER would have to create one too (an extra account and rent per
  transaction), and it adds nothing to what SPR's nullifier already enforces.

### 6.3 Not conflicts (noted)

- No BabyJubjub exists in Xark or the SPR crates; it is written from field
  operations (its base field is BN254's scalar field, the circuits' field).
- Lock notes are created by ordinary TRANSFER outputs: an output's `claim` is
  any field element, so a lock hash is accepted as is.
- TRANSFER cannot spend a lock note: it proves `Poseidon(TAG_CLAIM, secret) = claim`,
  and a lock hash has no such preimage (T8).
- Unshield already has two vault outputs, a zero-valued one and the change:
  the treasury fee output takes the zero one's place, so its pool shape (1_2)
  does not change.
- Domains follow `TAG_CLAIM`: `DOMAIN_LOCK = "vltlockh"` (8-byte ASCII as
  `u64`). There is no `DOMAIN_LOCK_NF` (resolution 6.2).
- The relay fee stays zero; no fee field is added.

## 7. Constraint estimate per path

The path is private, so one circuit holds all four paths and every proof costs
the same; the estimate is for that circuit. transfer2 today: 11,054 constraints
(FFT domain 16,384).

| Part | Estimate | Paths that use it (all are computed every time) |
| --- | --- | --- |
| transfer2 as today (2 inputs, 2 outputs, claims) | 11,054 | TRANSFER |
| Lock hash (two 4-input and one 8-input Poseidon, resolution 6.1) + `W = Poseidon(w)` | ~900 | CLAIM, LATE CLAIM, REFUND |
| `s·G` (fixed base, 250-bit scalar) | ~2,000 | lock paths |
| `R = k·G` (fixed base) | ~2,000 | all (TRANSFER: unused result) |
| `k·P` (variable base) | ~3,500 | lock paths |
| Mask `Poseidon(x, y)`, `c = s + mask`, R compression (sign of x: 254-bit decomposition) | ~600 | lock paths |
| Slot comparisons (T1, T2), fee check `10000·t ≥ v·fee_bps`, path selection, output rules | ~600 | all |
| **vault_universal, every path** | **~20,500** | domain 32,768 |
| **Measured** (`zolana zk compile`, reduced R1CS) | **22,240** | domain 32,768 |

So the vault proof roughly doubles (domain 16,384 to 32,768). The pool proof
stays `transfer_confidential_2_2` for a two-note transfer; section 8 has the
measured times.

## 8. Measurements

One machine, one localnet session per program (`scripts/s1-measure.ts`,
`scripts/s1-measure-web.ts`; raw numbers in `evidence/s1/`). The baseline is
the `mainnet-beta` source built with `test-keys` (transfer1, transfer2 and
the unshield without a fee), loaded at the same program ID and proven by its
own helper and keys.

**Constraints.** One circuit holds every path, so every path costs the same.

| Circuit | Constraints | Domain |
| --- | --- | --- |
| transfer1 (before) | 7,945 | 8,192 |
| transfer2 (before) | 11,054 | 16,384 |
| **vault_universal** (TRANSFER, CLAIM, LATE CLAIM, REFUND) | **22,240** | 32,768 |
| unshield, before → with the fee output | 9,144 → 9,616 | 16,384 |

**Vault proof, native** (the helper's `prove`, median of 5).

| Proof | ms |
| --- | --- |
| transfer1 | 846 |
| transfer2 | 1,119 |
| vault_universal, TRANSFER 1 note / 2 notes / CLAIM | 1,533 / 1,546 / 1,534 |
| unshield, before → after | 963 → 1,037 |

vault_universal is 1.37x transfer2 natively.

**Web app.** The vault proof runs in the helper's WebAssembly, single-threaded
in both modes; the pool proof runs threaded when the page is cross-origin
isolated. Vault proofs in Chromium (median of 3, same inputs as above):

| Proof | isolated | not isolated |
| --- | --- | --- |
| transfer1 | 2,116 ms | 2,101 ms |
| transfer2 | 2,966 ms | 2,919 ms |
| vault_universal, TRANSFER 1 note / 2 notes / CLAIM | 4,496 / 4,338 / 4,445 ms | 4,351 / 4,318 / 4,424 ms |

Proofs of the web app's own operations (localnet build, `pnpm test:web`,
`evidence/s1/web-app-proofs.json`):

| Operation | Prover | Vault proof | Pool proof | Total |
| --- | --- | --- | --- | --- |
| send (vault_universal + pool 2_2) | threaded | 4,335 ms | 218 ms | 4,553 ms |
| send (vault_universal + pool 2_2) | single-threaded | 5,413 ms | 1,069 ms | 6,482 ms |
| unshield (pool 1_2) | threaded | 3,122 ms | 172 ms | 3,294 ms |

Against today's transfer2 (its vault proof above plus the same 2_2 pool proof):

| Prover | transfer2 | vault_universal | Ratio |
| --- | --- | --- | --- |
| threaded | 2,966 + 218 = 3,184 ms | 4,553 ms (in the app) | **1.43x** |
| single-threaded | 2,919 + 1,069 = 3,988 ms | 4,318 + 1,069 = 5,387 ms (in Chromium); 6,482 ms (in the app) | **1.35x**; 1.63x |

Within the 2x target. A one-note send is now a 2_2 transaction, so against
today's transfer1 (2,116 + 172 ms with the 1_2 pool proof, threaded) it is
2.06x. The target is against transfer2, which is met, but if one-note sends
matter, the options (none implemented) each save part of the vault proof,
not a domain size (getting under 16,384 would need about 6,000 fewer
constraints):

- `k·P` with 2-bit windows over P, 2P, 3P: about 1,500 fewer constraints.
- Wider fixed-base windows (3 or 4 bits) for `s·G` and `k·G`: about 700 fewer.
- R as two public coordinates instead of compressing it in the circuit:
  about 700 fewer, but the instruction carries R as 64 bytes, or the program
  decompresses it (a field square root on chain).
- A separate one-input circuit would be cheaper but shows the input count,
  which the identical-shape rule (T10) rules out.

**Compute units and size** (one landed transaction of each shape; the client
sets 1,400,000 CU; transactions are version 1).

| Transaction | CU | Instruction data | Accounts (vault ix) | Message |
| --- | --- | --- | --- | --- |
| transfer1 | 240,491 | 978 B | 8 | 1,256 B |
| transfer2 | 246,315 | 1,011 B | 9 | 1,322 B |
| vault_universal TRANSFER 1 note | 250,557 | 1,083 B | 10 | 1,427 B |
| vault_universal TRANSFER 2 notes | 251,804 | 1,083 B | 10 | 1,427 B |
| vault_universal CLAIM | 250,188 | 1,083 B | 10 | 1,427 B |
| unshield with the fee | 252,008 | 987 B | 11 | 1,364 B |

vault_universal is 1.02x transfer2 in compute units. Every path is one
transaction of the same size: the transfer2 layout plus the config account
and the 72 bytes of reveal and slot bound.

## 9. As built

- **Slot B.** It is always registered: a real vault note, or an SPR dummy.
  The circuit reads `input_b.domain`; for a dummy it requires amount 0 and
  spends a zero-value copy shaped as a vault note (which `DataUtxo` accepts)
  but registers an all-dummy, closed `TokenUtxos` instead, so the pool sees a
  zero-hash slot that the client pads with `WalletUtxo::dummy`. Every
  allocation happens before the branch, so Xark's two arms rejoin. The lock
  paths require a dummy in slot B.
- **Reveal.** `R = k·Base8` and `c = s + Poseidon(k·P)`; R is circomlib's
  `packPoint` encoding, read as bytes 0..16 and 16..32. A TRANSFER's R is
  `r·Base8` for a uniform r mod the subgroup order and c is uniform mod p.
  The helper's `revealOpen` decompresses R, checks the subgroup and unmasks c.
- **BabyJubjub gadget** (`circuits/babyjub.rs`): complete addition (8
  constraints), 2-bit fixed-base windows from a generated table
  (`scripts/gen-babyjub-table.py`), double-and-add for a variable base.
  Tested against EIP-2494's vectors (Base8 = 8·G, addition, doubling, two
  scalar multiplications) before use.
- **Config account.** `[b"config"]` PDA holding `TREASURY_OWNER`, created by
  `INIT_CONFIG` (tag 4 since S5c; 3 is the beta state account's `INIT_STATE`). On localnet `scripts/localnet-config.ts` creates it
  at stack start with the claim of a public test secret. Transfers and
  unshields name it after the sponsor.
- **Mainnet beta.** Its circuits, verifiers, instructions and clients are
  kept behind `cfg(feature = "mainnet-beta")`. The `mainnet-beta` program
  built from this source is byte-identical to the deployed one
  (sha256 `8a3b73e2…4223f`).
- **Tests.** Rust: the gadget, the circuits and the lock paths
  (`tests/locks.rs`), natively. Localnet: `tests/localnet/s1.test.ts`
  covers the properties T1 to T11. Each refusal is shown twice: the client refuses, and
  `vault-prover-raw` cannot prove the honest lock-path assignment with one
  input or public field changed (wrong w or s_c, wrong c, TRANSFER path on a
  lock note, slot before T1 or T2, another treasury owner, value in a dummy
  slot), while the unchanged assignment proves.

**Differences from the original design**

- The config account adds one account to transfers and unshields (the
  treasury owner lives there), so the layout is transfer2's plus one.
- `INIT_CONFIG` accepted any initial caller in S1. Since S5a it creates or
  updates the account only when signed by the upgrade authority that the
  program's ProgramData account names; localnet loads the program as
  upgradeable with a test authority (`scripts/localnet-keys.ts`).
- The circuit also requires `fee_bps ∈ {0, 25}` and a dummy slot B on the
  lock paths; REFUND pays exactly the lock value to O_r.
- The unshield fee output is output 0 (where the zero-value output was).
- The web acceptance test has an opt-in proving-time log
  (`B2_WEB_PROVE_LOG`).
