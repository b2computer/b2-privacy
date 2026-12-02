# SKAS: Split-Key Atomic Settlement, protocol specification

## 1. Abstract

SKAS (split-key atomic settlement) is an atomic swap protocol between public SOL on Solana and private notes held inside the B2 vault program (`programs/vault/program/src/lib.rs`) over Solana Privacy Rings (SPR). Two parties—a user and a market maker—co-create a standard Ed25519 Solana address $J = U + M$ from secret key shares $u, m \in [1, 2^{250})$ while committing the identical discrete logarithms to BabyJubjub points $S_u = u \cdot \mathrm{Base8}$ and $S_m = m \cdot \mathrm{Base8}$ via cross-group discrete-logarithm equality (DLEQ) proofs (`packages/settlement-crypto/src/dleq.ts`). One party locks private value in a vault *lock note* inside the shielded pool (`programs/vault/program/src/circuits/lock.rs`), while the counterparty funds $J$ with public SOL. Spending the lock note through the universal Groth16 circuit `vault_universal` (`programs/vault/program/src/circuits/universal.rs`) requires publishing an encrypted *forced reveal* of the spender's BabyJubjub share to the counterparty's reveal key. Decrypting that reveal yields the scalar needed to compute $x = (u + m) \bmod L$ and sweep $J$ with a standard Ed25519 signature (`packages/settlement-crypto/src/ed25519.ts`). Because the vault program enforces all four spend paths (`TRANSFER`, `CLAIM`, `LATE CLAIM`, `REFUND`) inside one circuit with identical instruction layout (`programs/vault/program/src/instructions/transfer.rs`), the on-chain vault transaction carries no visible path indicator.

---

## 2. Notation

All encodings follow `packages/settlement-crypto/src/field.ts`, `packages/settlement-crypto/src/babyjub.ts`, `packages/settlement-crypto/src/ed25519.ts`, and `programs/vault/program/src/lib.rs`.

| Symbol | Meaning | Encoding / Domain | Reference |
| --- | --- | --- | --- |
| $p$ | BN254 scalar field modulus | $21888242871839275222246405745257275088548364400416034343698204186575808495617$ | `packages/settlement-crypto/src/field.ts`, `programs/vault/program/src/config.rs` |
| $L$ | Ed25519 prime subgroup order | $2^{252} + 27742317777372353535851937790883648493$ | `packages/settlement-crypto/src/field.ts` |
| $r$ | BabyJubjub prime subgroup order | $2736030358979909402780800718157159386076813972158567259200215660948447373041$ | `packages/settlement-crypto/src/field.ts` |
| $B$ | Ed25519 base point | Standard 32-byte compressed point | `packages/settlement-crypto/src/ed25519.ts` |
| $\mathrm{Base8}$ | BabyJubjub prime-subgroup generator | $(x, y) \in \mathbb{F}_p^2$ (EIP-2494) | `programs/vault/program/src/circuits/babyjub.rs` |
| $u, m$ | User and market maker secret shares | Integers in $[1, 2^{250})$ | `packages/settlement-crypto/src/shares.ts` |
| $U_{\mathrm{ed}}, M_{\mathrm{ed}}$ | Public Ed25519 share points | $u \cdot B$, $m \cdot B$ (32 bytes) | `packages/settlement-crypto/src/shares.ts` |
| $S_c, S_r$ | Claimant and refunder BabyJubjub shares | $s_c \cdot \mathrm{Base8}$, $s_r \cdot \mathrm{Base8}$ | `programs/vault/program/src/circuits/lock.rs` |
| $\rho_c, \rho_r$ | Reveal decryption secrets | Integers in $[1, r)$ | `packages/settlement-crypto/src/reveal.ts` |
| $P_c, P_r$ | Reveal encryption public keys | $\rho_c \cdot \mathrm{Base8}$, $\rho_r \cdot \mathrm{Base8}$ | `packages/settlement-crypto/src/reveal.ts` |
| $J, J'$ | Split-key Solana addresses (entry, exit) | $U_{\mathrm{ed}} + M_{\mathrm{ed}}$ (32-byte Ed25519 pubkey, base58) | `packages/settlement-crypto/src/ed25519.ts` |
| $w, W$ | Authorization code and its hash | $w \in [0, 2^{248})$ (31 random bytes), $W = \mathrm{Poseidon}(w)$ | `packages/settlement-crypto/src/lock.ts` |
| $T_1, T_2$ | Refund slot and late-claim slot | Solana `u64` slot numbers ($T_2 = 0$ disables late claim) | `programs/vault/program/src/circuits/lock.rs` |
| $O_r$ | Refund output claim | Element of $\mathbb{F}_p$ (32 bytes BE) | `programs/vault/program/src/circuits/lock.rs` |
| $f$ | Protocol fee rate (`fee_bps`) | $f \in \{0, 25\}$ basis points | `programs/vault/program/src/circuits/universal.rs` |
| $\mathrm{Poseidon}(\cdot)$ | Circom/SPR Poseidon hash over $\mathbb{F}_p$ | Arity $1 \dots 12$ | `programs/vault/program/src/circuits/lock.rs` |

---

## 3. Parties and trust assumptions

- **User (`U`)**: holds a move seed (`packages/settlement-client/src/move.ts`) from which all session IDs, key shares, reveal secrets, viewing keys, and exit authorization codes are derived deterministically. Runs client code locally (browser Web Worker in `apps/web/src/worker.ts` or Node client in `packages/settlement-client/`).
- **Entry market maker (`MM1`)**: holds private vault inventory and swaps private SOL notes for public SOL deposited by `U` to $J$ (`apps/mm/src/service.ts`).
- **Exit market maker (`MM2`)**: holds public SOL in hot wallets and swaps public SOL funded to $J'$ for private lock notes locked by `U` (`apps/mm/src/service.ts`).
- **Fee relay**: stateless HTTP service (`apps/relay/src/index.ts`) that pays Solana transaction fees and SPR per-nullifier tree fees for valid vault transactions without signing as a note owner or funder.
- **Solana runtime, SPR pool program, and B2 vault program**: trusted to execute bytecode faithfully and enforce consensus finality (`ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW` and `E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6`).

### Trust assumptions

1. **Cryptographic soundness**: Discrete logarithm hardness on Ed25519 and BabyJubjub, collision and preimage resistance of SHA-256 and Poseidon over BN254, and knowledge soundness of Groth16 on BN254.
2. **Groth16 setup (current launch caveat)**: The mainnet verifying keys in `programs/vault/program/src/verifier/mainnet/` were produced by a single-party setup (`docs/SETUP.md`). Whoever retained that setup randomness could forge vault proofs. A public multi-party ceremony is an open production gate (`docs/PRODUCTION_GATES.md`).
3. **Liveness before deadlines**: Each party must observe the chain and submit its claim or refund before the counterparty's deadline window ($T_1$ or $T_2$) elapses (`apps/mm/src/service.ts`, `packages/settlement-client/src/move.ts`).
4. **Separate RPCs and market maker operators (privacy assumption)**: In launch beta, B2 operates both `MM1` and `MM2` (`docs/PRIVACY.md`). Safety (atomicity and non-custody) does not depend on operator independence; privacy against infrastructure correlation does.

---

## 4. Cryptographic primitives

### 4.1 Key share derivation (`packages/settlement-crypto/src/shares.ts`)

Every key share $s$ satisfies $1 \le s < 2^{250}$, which lies strictly inside both $L$ (Ed25519) and $r$ (BabyJubjub) and fits the 250-bit circuit scalar decomposition (`programs/vault/program/src/circuits/babyjub.rs`):

$$s = \left(\mathrm{uint}_{512}^{\mathrm{BE}}\!\left(\mathrm{HKDF\text{-}SHA256}(\mathrm{seed},\ \texttt{"b2/settlement/v1"},\ \texttt{"share"} \parallel \mathrm{u32}_{\mathrm{BE}}(\mathrm{index}),\ 64)\right) \bmod (2^{250} - 1)\right) + 1$$

Market makers draw 64 uniform random bytes instead of deriving from a move seed (`randomShare` in `packages/settlement-crypto/src/shares.ts`). Public points are $S_{\mathrm{ed}} = s \cdot B$ and $S_{\mathrm{bj}} = s \cdot \mathrm{Base8}$.

### 4.2 Ed25519 and BabyJubjub validation (`packages/settlement-crypto/src/ed25519.ts`, `packages/settlement-crypto/src/validate.ts`)

- **Ed25519** (`validateEdPoint`): 32 bytes; canonical encoding ($y < 2^{255}-19$ and re-encodes identically); on curve; non-identity; prime-order subgroup (`isTorsionFree`, no 2-, 4-, or 8-torsion).
- **BabyJubjub** (`validateBjPoint`, `programs/vault/program/src/circuits/babyjub.rs`): twisted Edwards curve $a x^2 + y^2 = 1 + d x^2 y^2$ over $\mathbb{F}_p$ with $a = 168700$, $d = 168696$, and generator $\mathrm{Base8}$. Packed wire form (`packPoint`) encodes $y$ in 32-byte little-endian with bit 7 of byte 31 set iff $x > (p-1)/2$. Validation checks $y < p$, rejects a sign bit when $x = 0$, verifies canonical re-encoding, curve membership, non-identity, and $r \cdot P = \mathcal{O}$.

### 4.3 Cross-group DLEQ proof (`packages/settlement-crypto/src/dleq.ts`)

To prove that $S_{\mathrm{ed}} = s \cdot B$ and $S_{\mathrm{bj}} = s \cdot \mathrm{Base8}$ share the same discrete logarithm $s = \sum_{i=0}^{249} b_i 2^i \in [0, 2^{250})$, SKAS implements the bit-by-bit cross-group DLEQ construction (following arXiv 2101.12332, section 3.5; `docs/notes/skas-s2.md`):

- **Independent generators** (nothing-up-my-sleeve):
  - $H_{\mathrm{ed}}$: RFC 9380 `edwards25519_XMD:SHA-512_ELL2_RO_` of `"generator"` with DST `"b2/settlement/dleq/v1/H_ed"`, cofactor cleared (`packages/settlement-crypto/src/dleq.ts`).
  - $H_{\mathrm{bj}}$: $8 \cdot Q$ for the smallest $c \ge 0$ such that $y = \mathrm{SHA256}(\texttt{"b2/settlement/dleq/v1/H\_bj"} \parallel \mathrm{u32}_{\mathrm{BE}}(c)) \bmod p$ yields a valid curve point $Q$ with even $x$ and $8 \cdot Q \neq \mathcal{O}$ (`hashToBabyJub` in `packages/settlement-crypto/src/dleq.ts`).
- **Bit commitments**: For $i \in \{0, \dots, 249\}$, sample blinders $r_i \in \mathbb{Z}_L$, $s_i \in \mathbb{Z}_r$ constrained by $\sum_{i=0}^{249} 2^i r_i \equiv 0 \pmod L$ and $\sum_{i=0}^{249} 2^i s_i \equiv 0 \pmod r$, and form:

$$C_i = b_i \cdot B + r_i \cdot H_{\mathrm{ed}}, \qquad D_i = b_i \cdot \mathrm{Base8} + s_i \cdot H_{\mathrm{bj}}$$

Commitments travel divided by 8 ($C'_i = 8^{-1} C_i$, $D'_i = 8^{-1} D_i$); the verifier multiplies by 8 to enforce prime-order subgroup membership without per-bit subgroup checks, then verifies $\sum_{i=0}^{249} 2^i C_i = S_{\mathrm{ed}}$ and $\sum_{i=0}^{249} 2^i D_i = S_{\mathrm{bj}}$.
- **Coupled 2-member AOS ring signature per bit**: Member $0$ proves knowledge of $(r_i, s_i)$ for $(C_i, D_i)$; member $1$ proves knowledge of $(r_i, s_i)$ for $(C_i - B, D_i - \mathrm{Base8})$. Both groups share a single 128-bit Fiat-Shamir challenge derived with SHA-256 over `"b2/settlement/dleq/v1"`, the 32-byte `sessionId` context, $S_{\mathrm{ed}}$, $S_{\mathrm{bj}}$, bit index $i$, member index $m$, and commitments (`packages/settlement-crypto/src/dleq.ts`).
- **Wire size**: $250 \times 240 = 60{,}000$ bytes (`DLEQ_PROOF_BYTES` in `packages/settlement-crypto/src/dleq.ts`).

### 4.4 Poseidon and Groth16 (`programs/vault/program/src/circuits/`)

- **Poseidon**: BN254 Poseidon (Circom/SPR parameters, arity 1–12 via `spr_program::poseidon` and `@heliuslabs/spr`).
- **Groth16**: BN254 Groth16 compiled with Xark 0.3.1 (`xark-groth16`) and verified on Solana via `groth16-solana 0.3.1` (`programs/vault/Cargo.toml`). Each vault proof is a 128-byte compressed proof (`a` 32 B, `b` 64 B, `c` 32 B; `packages/core/src/vault/layout.ts`) with a single hashed public input `public_hash` binding all circuit public fields and the SPR pool's `private_tx_hash`.

### 4.5 Vault notes and lock notes (`programs/vault/program/src/circuits/lock.rs`, `programs/vault/program/src/circuits/state.rs`)

Every vault UTXO is an SPR `DataUtxo<VaultTerms>` owned by the vault PDA (`VAULT_PDA`) in tree 0 (`777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor`). Its 32-byte `utxo_data` holds a single field element `claim`:

- **Ordinary vault note**: $\mathrm{claim} = \mathrm{Poseidon}(\mathrm{TAG\_CLAIM}, \mathrm{secret})$, where $\mathrm{TAG\_CLAIM} = \texttt{0x766c74636c61696d}$ (`"vltclaim"`, `programs/vault/program/src/lib.rs`, `programs/vault/program/src/circuits/claim.rs`).
- **Lock note**: $\mathrm{claim} = \mathrm{lock\_owner}(\mathrm{terms})$, computed in two Poseidon levels to stay within SPR's 12-input limit (`programs/vault/program/src/circuits/lock.rs`, `packages/settlement-crypto/src/lock.ts`):

$$H_c = \mathrm{Poseidon}(S_c.x,\ S_c.y,\ P_c.x,\ P_c.y), \qquad H_r = \mathrm{Poseidon}(S_r.x,\ S_r.y,\ P_r.x,\ P_r.y)$$

$$\mathrm{lock\_owner} = \mathrm{Poseidon}(\mathrm{DOMAIN\_LOCK},\ H_c,\ H_r,\ W,\ T_1,\ T_2,\ O_r,\ f)$$

where $\mathrm{DOMAIN\_LOCK} = \texttt{0x766c746c6f636b68}$ (`"vltlockh"`). Because lock notes are ordinary outputs of `TRANSFER`, creating a lock note is indistinguishable on-chain from paying a vault address. Both parties compute the note's SPR nullifier $\mathrm{nf} = \mathrm{Poseidon}(\mathrm{utxo\_hash}, \mathrm{blinding}, 0)$ off-chain (`lockNullifier` in `packages/settlement-crypto/src/lock.ts`) to detect when the lock is spent.

---

## 5. The split-key address $J = U + M$

Given validated shares $U_{\mathrm{ed}} = u \cdot B$ and $M_{\mathrm{ed}} = m \cdot B$, both parties compute:

$$J = U_{\mathrm{ed}} + M_{\mathrm{ed}}$$

`splitKeyAddress` (`packages/settlement-crypto/src/ed25519.ts`) rejects $J$ if it is the identity or has a small-order component. To spend from $J$ on Solana once both shares are known, the sweeper forms the combined scalar:

$$x = (u + m) \bmod L$$

and produces a standard Ed25519 signature over the compiled Solana transaction message $M_{\mathrm{tx}}$ using deterministic nonce derivation (`signWithScalar` in `packages/settlement-crypto/src/ed25519.ts`):

$$r_{\mathrm{sig}} = \mathrm{SHA512}\!\left(\texttt{"b2/settlement/nonce/v1"} \parallel \mathrm{LE}_{32}(x) \parallel M_{\mathrm{tx}}\right) \bmod L, \qquad R_{\mathrm{sig}} = r_{\mathrm{sig}} \cdot B$$

$$S_{\mathrm{sig}} = \left(r_{\mathrm{sig}} + \mathrm{SHA512}(R_{\mathrm{sig}} \parallel J \parallel M_{\mathrm{tx}}) \cdot x\right) \bmod L$$

The Solana runtime verifies $(R_{\mathrm{sig}}, S_{\mathrm{sig}})$ against public key $J$ as an ordinary Ed25519 signature (`S_sig · B = R_sig + H(R_sig || J || M_tx) · J`), because $x \cdot B = (u + m) \cdot B = J$.

---

## 6. Entry protocol (public SOL $\to$ private vault note)

Implemented in `packages/settlement-client/src/move.ts` (`#entrySetup`, `#entry`) and `apps/mm/src/service.ts`:

1. **Quote (`POST /quote`)**: `U` sends a fresh 32-byte `sessionId`, `side: "entry"`, and public deposit amount $a$. `MM1` computes spread $s_{\mathrm{entry}} = \max(\lceil a \cdot \mathrm{per100k} / 100000 \rceil, s_{\min})$ and lock value $v = a - s_{\mathrm{entry}}$ (`entryAmounts` in `packages/settlement-client/src/protocol.ts`), draws random $m, \rho_m$, authorization code $w$ with $W = \mathrm{Poseidon}(w)$, deadlines $T_1 = \mathrm{slot} + \Delta_{\mathrm{entry,ref}}$ and $T_2 = \mathrm{slot} + \Delta_{\mathrm{entry,late}}$, and returns $(M_{\mathrm{ed}}, M_{\mathrm{bj}}, P_m, \pi_{\mathrm{DLEQ}}(m), W, T_1, T_2)$.
2. **Session (`POST /session`)**: `U` verifies quote arithmetic, deadline bounds ($T_1 < T_2 \le T_1 + 324{,}000$), and $\pi_{\mathrm{DLEQ}}(m)$ (`acceptShare`), derives $(u, \rho_u)$ and a single-use lock viewing secret, sends $(U_{\mathrm{ed}}, U_{\mathrm{bj}}, P_u, \pi_{\mathrm{DLEQ}}(u), \mathrm{lockViewingSecret})$, and both sides verify $J = U_{\mathrm{ed}} + M_{\mathrm{ed}}$.
3. **Lock (`POST /lock`)**: `MM1` creates a vault lock note of value $v$ with:
   - Claimant (user): $S_c = U_{\mathrm{bj}}$, $P_c = P_m$ (user reveals $u$ to `MM1`).
   - Refunder (`MM1`): $S_r = M_{\mathrm{bj}}$, $P_r = P_u$ (`MM1` reveals $m$ to `U`).
   - $W = \mathrm{Poseidon}(w)$, $T_1$, $T_2$, $O_r = \text{MM1's refund claim}$, $f = 0$.
   `U` verifies the lock transaction on-chain at finalized commitment (`#lockInTransaction`), confirming vault program ownership, exact value $v$, and exact commitment $\mathrm{lock\_owner}(\mathrm{terms})$ before showing $J$ to the depositor.
4. **Fund $J$**: The user sends exact amount $a$ of public SOL to $J$.
5. **Authorize (`POST /authorize`)**: Once `MM1` confirms balance $\ge a$ at $J$ on finalized commitment (on both configured RPCs when `MM_RPC_URL_2` is set; `apps/mm/src/service.ts`), `MM1` returns $w$.
6. **Claim & forced reveal**: `U` spends the lock note via `vault_universal` (`PATH_CLAIM`) using $(u, w, k)$ into `U`'s private note of value $v$ (or directly into a recipient's `b2:` address `VaultRequest` in entry-only mode, below), publishing the forced reveal of $u$ encrypted to $P_m$ in `TransferArgs.reveal`.
7. **Sweep $J$**: `MM1`'s watcher detects the lock's nullifier, reads `TransferArgs.reveal` from the spending transaction, decrypts $u$ with $\rho_m$, computes $x = (u + m) \bmod L$, and sweeps $J$ to `MM_SWEEP_TO` after a random delay in $[\mathrm{MM\_SWEEP\_MIN\_S}, \mathrm{MM\_SWEEP\_MAX\_S}]$ (`apps/mm/src/service.ts`).

### 6.1 Entry-only transfers to a `b2:` address (`packages/settlement-client/src/deposit.ts`, `move.ts`, `code.ts`)

Both adding funds to a user's own B2 wallet (`startDeposit` / `resumeDeposit` in `packages/settlement-client/src/deposit.ts`) and paying a recipient's `b2:` address from any public Solana wallet (`b2Destination` in `packages/settlement-client/src/move.ts`, encoded in `b2move2` codes with tag `0x80` in `packages/settlement-client/src/code.ts`) run the entry leg alone with no exit leg:

- In Step 6, `U` sets the `PATH_CLAIM` payment output directly to the target `b2:` `VaultRequest` (viewing public key and `claim`, decoded by `decodeVaultPayee`), skipping `MM2`.
- During Steps 1–3, `U` hands `MM1` only a single-use `lockViewingSecret` derived from the move/deposit seed (`#lockView("entry")` in `packages/settlement-client/src/move.ts`) so `MM1` can recognize the lock note. `U` never sends the recipient's `b2:` address to `MM1`, and `PATH_CLAIM` encrypts the output under a fresh one-time key `R` (`packages/core/src/vault/vault.ts`). Consequently, `MM1` observes only the single-use lock viewing key and one-time key `R`, never the destination `b2:` address.

---

## 7. Exit protocol (private vault note $\to$ public SOL)

A move exits in $1 \dots 4$ parts according to the privacy level (`planParts` in `packages/settlement-client/src/plan.ts`). For each part of lock value $v$ (`#exitPart` in `packages/settlement-client/src/move.ts`, `apps/mm/src/service.ts`):

1. **Quote (`POST /quote`)**: `U` sends fresh `sessionId`, `side: "exit"`, and lock value $v$. `MM2` computes protocol fee $\phi = \lceil v \cdot 25 / 10000 \rceil$, spread $s_{\mathrm{exit}} = \max(\lceil v \cdot \mathrm{per100k} / 100000 \rceil, s_{\min})$, and net payout $p_{\mathrm{out}} = v - \phi - s_{\mathrm{exit}}$ (`exitAmounts` in `packages/settlement-client/src/protocol.ts`), returning $(M'_{\mathrm{ed}}, M'_{\mathrm{bj}}, P'_m, \pi_{\mathrm{DLEQ}}(m'), T_1, T_2)$.
2. **Session (`POST /session`)**: `U` verifies quote arithmetic, deadline bounds, and $\pi_{\mathrm{DLEQ}}(m')$, sends $(U'_{\mathrm{ed}}, U'_{\mathrm{bj}}, P'_u, \pi_{\mathrm{DLEQ}}(u'), \mathrm{lockViewingSecret})$, and both sides verify $J' = U'_{\mathrm{ed}} + M'_{\mathrm{ed}}$.
3. **Lock (`POST /lock`)**: `U` locks value $v$ in a vault lock note (via the fee relay) with:
   - Claimant (`MM2`): $S_c = M'_{\mathrm{bj}}$, $P_c = P'_u$ (`MM2` reveals $m'$ to `U`).
   - Refunder (user): $S_r = U'_{\mathrm{bj}}$, $P_r = P'_m$ (`U` reveals $u'$ to `MM2`).
   - $W = \mathrm{Poseidon}(w')$ (generated by `U`), $T_1$, $T_2$, $O_r = \text{U's refund claim}$, $f = 25$.
   `U` posts the opening to `MM2`. `MM2` verifies the lock note on-chain (finalized, vault program, exact terms, value $v$, and `fee_bps = 25`).
4. **Fund $J'$**: `MM2` transfers $p_{\mathrm{out}} + 5{,}000$ lamports (payout plus one-signature `SWEEP_FEE`) from one of its hot wallets to $J'$.
5. **Authorize (`POST /authorize`)**: Once `U` observes balance $\ge p_{\mathrm{out}} + 5{,}000$ at $J'$, `U` sends $w'$ to `MM2`.
6. **Claim & forced reveal**: `MM2` spends the lock note via `vault_universal` (`PATH_CLAIM`), paying output 0 to `MM2`'s private note and output 1 (at least $\phi$) to the on-chain `treasury_owner` read from `CONFIG_PDA`, while publishing the forced reveal of $m'$ encrypted to $P'_u$.
7. **Sweep $J'$ (`POST /broadcast`)**: `U` detects the lock's nullifier, decrypts $m'$ from `TransferArgs.reveal` with $\rho'_u$, computes $x' = (u' + m') \bmod L$, signs the $J' \to \mathrm{destination}$ transfer locally, and submits the signed wire transaction through `MM2`'s `POST /broadcast` endpoint so the exit RPC observes no `sendTransaction` from the user (`packages/settlement-client/src/move.ts`).

---

## 8. Refund and late-claim paths

Enforced identically in `programs/vault/program/src/circuits/universal.rs` and `programs/vault/program/src/instructions/transfer.rs`:

- **On-chain clock bound**: Every `TRANSFER` instruction supplies `slot_bound: u64`. The program checks `slot_bound <= Clock::get()?.slot` (`VaultError::SlotBoundInFuture`) and passes `slot_bound` as a public input to `vault_universal`.
- **`PATH_REFUND` (`path = 3`)**: Requires `slot_bound >= lock.refund_slot` ($T_1$), `share · Base8 == S_r`, forced reveal of $s_r$ to $P_r$, `payment_claim == lock.refund_owner` ($O_r$), and `payment_amount == lock_value` (the full lock value returns to $O_r$, zero fee).
  - **Entry refund**: If `U` does not deposit $a$ (or sends the wrong amount) before $T_1$, `MM1` runs `PATH_REFUND`, recovering $v$ and revealing $m$ to `U`. `U` decrypts $m$, derives $x = (u + m) \bmod L$, and sweeps any SOL sitting at $J$ back to the funding address (or user-confirmed refund address; `packages/settlement-client/src/move.ts`).
  - **Exit refund**: If `MM2` fails to fund $J'$ (or fails to claim) before $T_1$, `U` runs `PATH_REFUND`, recovering $v$ into a private refund note and revealing $u'$ to `MM2`. If `MM2` had funded $J'$, `MM2` decrypts $u'$ and recovers $J'$.
- **`PATH_LATE_CLAIM` (`path = 2`)**: Requires `lock.late_claim_slot != 0`, `slot_bound >= lock.late_claim_slot` ($T_2$), `share · Base8 == S_c`, forced reveal of $s_c$ to $P_c$, and (when $f \neq 0$) fee output to `treasury_owner` of at least $\lceil v \cdot f / 10000 \rceil$.
  - **Purpose**: Removes any griefing lockup if a counterparty withholds $w$ after receiving funds on $J$ (or $J'$). For entry, if `U` funded $J$ and `MM1` withholds $w$ (and does not refund at $T_1$), `U` claims at $T_2$ without $w$, revealing $u$ so `MM1` can still sweep $J$. Symmetrically for exit, if `MM2` funded $J'$ and `U` withholds $w'$ (and does not refund at $T_1$), `MM2` claims at $T_2$ without $w'$, revealing $m'$ so `U` can still sweep $J'$.

---

## 9. The forced reveal and why it makes the swap atomic

On every lock-spend path (`CLAIM`, `LATE CLAIM`, `REFUND`), `vault_universal` computes (`programs/vault/program/src/circuits/universal.rs`):

$$\mathrm{shared} = k \cdot P, \qquad \mathrm{mask} = \mathrm{Poseidon}(\mathrm{shared}.x,\ \mathrm{shared}.y)$$

$$R = k \cdot \mathrm{Base8}, \qquad c = (s + \mathrm{mask}) \bmod p$$

and constrains the public inputs `(reveal_r_lo, reveal_r_hi)` to equal $\mathrm{compress}(R)$ and `reveal_c` to equal $c$, while constraining $s \cdot \mathrm{Base8} = S_{\mathrm{expected}}$ ($S_c$ or $S_r$) with $s \in [0, 2^{250})$ (from the 250-bit scalar decomposition in `mul_base`, `programs/vault/program/src/circuits/babyjub.rs`).

Because:
1. The lock note has exactly one SPR nullifier $\mathrm{nf} = \mathrm{Poseidon}(\mathrm{utxo\_hash}, \mathrm{blinding}, 0)$, so at most one transaction can ever spend it (SPR double-spend prevention).
2. `TransferArgs.reveal` is hashed into the vault proof's `public_hash` (`programs/vault/program/src/instructions/transfer.rs`), so no transaction can spend the lock note without posting $(R, c)$ on-chain.
3. The counterparty holds $\rho$ such that $P = \rho \cdot \mathrm{Base8}$, so by Diffie-Hellman symmetry $\rho \cdot R = \rho k \cdot \mathrm{Base8} = k \cdot P = \mathrm{shared}$, yielding $s = (c - \mathrm{Poseidon}((\rho \cdot R).x, (\rho \cdot R).y)) \bmod p$ (`decryptReveal` in `packages/settlement-crypto/src/reveal.ts`).
4. The earlier DLEQ proof binds the unique $s \in [1, 2^{250})$ satisfying $s \cdot \mathrm{Base8} = S_{\mathrm{bj}}$ to the same scalar $s \cdot B = S_{\mathrm{ed}}$, so $(u + m) \bmod L$ equals the discrete logarithm of $J = U_{\mathrm{ed}} + M_{\mathrm{ed}}$ by group homomorphism.

Therefore, the lock note cannot move to the claimant without giving the counterparty control of $J$ (or $J'$), and cannot refund to the refunder without giving the counterparty control of $J$ (or $J'$). Either both legs settle or both revert.

---

## 10. Parameters

All defaults verified against `packages/settlement-client/src/protocol.ts`, `packages/settlement-client/src/plan.ts`, `packages/settlement-client/src/move.ts`, `apps/mm/src/main.ts`, `apps/mm/src/service.ts`, and `programs/vault/program/src/state.rs`.

| Parameter | Default value | Enforcement / Source |
| --- | --- | --- |
| Minimum move (`LIMITS.minMove`) | `10,000,000` lamports (0.01 SOL) | `packages/settlement-client/src/protocol.ts` |
| Maximum move ceiling (`LIMITS.maxMove` / `MM_MAX_MOVE_LAMPORTS`) | `1,000,000,000` lamports (1 SOL), capped at 40% of inventory | `packages/settlement-client/src/protocol.ts`, `apps/mm/src/service.ts` |
| Minimum exit part payout (`LIMITS.minPartPayout`) | `2,000,000` lamports (0.002 SOL); each part $\ge 15\%$ of total | `packages/settlement-client/src/protocol.ts`, `packages/settlement-client/src/plan.ts` |
| Market maker spread (`DEFAULT_SPREAD`) | `7.5` bps (`75 / 100,000`), min `150,000` lamports | `packages/settlement-client/src/protocol.ts`, `apps/mm/src/main.ts` |
| Protocol fee (`LOCK_FEE_BPS` / `UNSHIELD_FEE_BPS`) | `0` bps (entry), `25` bps (exit and direct unshield, rounded up) | `programs/vault/program/src/circuits/universal.rs`, `unshield.rs` |
| Sweep transaction fee (`SWEEP_FEE`) | `5,000` lamports (one Ed25519 signature) | `packages/settlement-client/src/protocol.ts` |
| Entry refund deadline (`MM_ENTRY_REFUND_SLOTS`, $T_1$) | `+2,250` slots (~15 min, estimated at 400 ms/slot) | `apps/mm/src/main.ts`, `apps/mm/src/service.ts` |
| Exit refund deadline (`MM_EXIT_REFUND_SLOTS`, $T_1$) | `+4,500` slots (~30 min, estimated at 400 ms/slot) | `apps/mm/src/main.ts`, `apps/mm/src/service.ts` |
| Entry & exit late-claim deadline ($T_2$) | `+216,000` slots (~24 h, estimated at 400 ms/slot) | `apps/mm/src/main.ts`, `apps/mm/src/service.ts` |
| Client max late-claim wait (`MAX_LATE_CLAIM_WAIT`) | `324,000` slots after $T_1$ (~36 h, estimated) | `packages/settlement-client/src/move.ts` |
| Privacy levels (`planParts`) | `fast`: 1–2 parts, 0 delay; `standard`: 2–4 parts, 20–90 min; `maximum`: 3–4 parts, 1–3 days | `packages/settlement-client/src/plan.ts` |
| On-chain pool shield limits (`config.rs`, `state.rs`) | v1 defaults: `1,000,000,000` lamports/shield (1 SOL), `25,000,000,000` total (25 SOL); adjustable in v2 via `SET_LIMITS` (tag 5); current mainnet: `25,000,000,000` lamports/shield (25 SOL), `500,000,000,000` total (500 SOL) | `programs/vault/program/src/config.rs`, `state.rs` |
| MM exposure & rate limits | In-flight $\le 80\%$ inventory; unfunded $\le 20\%$ inventory; hourly $\le 3 \times \text{maxMove}$; 600 req/min/IP | `apps/mm/src/service.ts`, `apps/mm/src/main.ts` |
| MM sweep delay (`MM_SWEEP_MIN_S`..`MAX_S`) | `30` s to `600` s random delay before sweeping $J$ / recovering $J'$ | `apps/mm/src/main.ts` |
| MM circuit breaker (`MM_BREAKER_DROP_LAMPORTS`) | Trips if pair net worth drops $> 1$ SOL below high-water mark on 2 checks (30 s apart, both RPCs) | `apps/mm/src/service.ts` |
| MM session retention (`MM_RETENTION_DAYS`) | `7` days after terminal state (fee ledger retained permanently) | `apps/mm/src/store.ts`, `apps/mm/src/main.ts` |

---

## 11. State machines

### Entry state machine (`MM1` / User)

```mermaid
stateDiagram-v2
    [*] --> quoted: POST /quote
    quoted --> session: POST /session (DLEQ + J = U + M)
    session --> locked: POST /lock (MM1 locks note v)
    locked --> authorized: Deposit >= a finalized; POST /authorize returns w
    locked --> refunded: slot >= T1 and unfunded (MM1 PATH_REFUND reveals m)
    authorized --> swept: User PATH_CLAIM reveals u; MM1 sweeps J
    locked --> swept: slot >= T2 (User PATH_LATE_CLAIM reveals u; MM1 sweeps J)
    refunded --> [*]: User decrypts m and sweeps J back (if any SOL present)
    swept --> [*]
```

### Exit state machine (`MM2` / User, per part)

```mermaid
stateDiagram-v2
    [*] --> quoted: POST /quote
    quoted --> session: POST /session (DLEQ + J' = U' + M')
    session --> locked: User locks note v; POST /lock (opening verified)
    locked --> funded: MM2 funds J' with payout + 5000 lamports
    funded --> claimed: User POST /authorize (w'); MM2 PATH_CLAIM reveals m'
    funded --> claimed: slot >= T2 (MM2 PATH_LATE_CLAIM reveals m')
    funded --> recovered: slot >= T1 (User PATH_REFUND reveals u'; MM2 sweeps J')
    locked --> closed: slot >= T1 before J' funded (User PATH_REFUND)
    claimed --> [*]: User decrypts m' and sweeps J' to destination via POST /broadcast
    recovered --> [*]: User retries part with refunded note
    closed --> [*]: User retries part with refunded note
```

---

## 12. Security properties

### Claim 1: Swap atomicity
- **Adversary**: Either counterparty (`U` or `MM`) acting arbitrarily, including aborting, withholding authorization codes, submitting malformed DLEQ proofs, or racing `CLAIM` against `REFUND`.
- **Conditions**: Cryptographic primitives in Section 4 are sound; Groth16 setup trapdoor is not known to the adversary; the honest party observes finalized chain state and submits its transaction before the counterparty's deadline window ($T_1$ or $T_2$) expires; the honest party validates the lock note's commitment and value on-chain before funding $J$ (entry) or funding $J'$ (exit).
- **Property**: If the claimant spends the lock note (`CLAIM` or `LATE CLAIM`), the counterparty learns the scalar share that completes $x = (u + m) \bmod L$ and controls $J$ (or $J'$). If the refunder spends the lock note (`REFUND`), the refunder recovers the full lock value $v$ and the counterparty learns the scalar share that completes $J$ (or $J'$). Because SPR permits at most one spend per nullifier, no execution leaves one party holding both the private lock note and the public SOL at $J$ (or $J'$), provided the honest party acts before the counterparty's deadline.

### Claim 2: Non-custody
- **Adversary**: `MM1`, `MM2`, or the fee relay, individually or colluding, attempting to steal user funds without settling the swap.
- **Conditions**: Same as Claim 1, plus the user keeps its move seed secret and does not send public SOL to $J$ until `#lockInTransaction` verifies `MM1`'s lock note on finalized chain state.
- **Property**: Neither `MM1` nor `MM2` can unilaterally spend $J$ or $J'$ because neither knows $u$ (or $u'$) until the user publishes a `vault_universal` spend revealing it. The fee relay cannot alter transaction outputs or claim values because `private_tx_hash` binds outputs to the Groth16 proofs (`programs/vault/program/src/instructions/transfer.rs`, `apps/relay/src/tx.ts`).

### Claim 3: On-chain hiding inside the pool
- **Adversary**: A passive public-chain observer reading all Solana transactions and SPR tree state.
- **Conditions**: Groth16 zero-knowledge holds; `vault_universal` is used for all private transfers and lock spends; ordinary `TRANSFER` transactions populate `TransferArgs.reveal` with a uniform random BabyJubjub point $R$ and uniform random $c \in \mathbb{F}_p$ (`dummyReveal` in `packages/settlement-crypto/src/reveal.ts`); one-note transfers pad slot B with an SPR dummy input (`programs/vault/program/src/circuits/universal.rs`).
- **Property**: Every `TRANSFER` instruction has identical account count (10 accounts), instruction data length (1,083 bytes), pool proof shape (`transfer_confidential_2_2`), and two encrypted vault outputs (`docs/BENCHMARKS.md`). On-chain bytes do not distinguish a direct private payment from a SKAS lock creation, `CLAIM`, `LATE CLAIM`, or `REFUND`, and do not expose note amounts, claims, or sender/recipient identities. Timing and public-leg correlations outside the pool are **not** hidden (see Section 14 and `docs/PRIVACY.md`).

---

## 13. What each party learns

| Party | Learns | Does not learn (cryptographically) |
| --- | --- | --- |
| **Public chain observer** | Shield/unshield public accounts and amounts; $J$ funder, $J$ sweep target, $J'$ funding hot wallet, $J'$ destination, public SOL amounts, and timestamps; vault transaction timestamps and `slot_bound`; opaque 64-byte `reveal` values | In-pool sender, recipient, note amounts, whether a vault `TRANSFER` is a direct payment or a SKAS lock path, or which lock nullifier links to which public $J$ or $J'$ |
| **Fee relay** | Client IP address (hashed with per-deploy salt for 1-hour rate limit, `apps/relay/src/ledger.ts`); submitted wire transactions and submission time | Plaintext note amounts, claims, recipients, or user keys |
| **Entry MM (`MM1`)** | User IP (salted hash in memory for rate limit), deposit amount $a$, $J$, $J$'s funding source, entry lock note opening, `sessionId`, and timing | Exit destination address, exit split schedule, or user's private wallet seed (unless colluding with `MM2`) |
| **Exit MM (`MM2`)** | User IP (salted hash in memory for rate limit), exit part value $v$, $J'$, destination address (from `POST /broadcast` signed sweep tx), exit lock opening, `sessionId`, and timing | Entry funding source or user's private wallet seed (unless colluding with `MM1`) |
| **Entry RPC / Exit RPC** | Client IP and RPC queries made to that RPC (`apps/web/scripts/build.ts` supports separate `B2_WEB_RPC_URL` and `B2_WEB_RPC_URL_EXIT`) | Queries sent to the other RPC (when distinct RPC providers are configured) |
| **Combined `MM1` + `MM2` operator (launch phase)** | Both entry and exit sessions, amounts, timestamps, and IP hashes; can correlate $a \approx \sum v_i$ across sessions | User's private wallet seed or in-pool payments unrelated to SKAS moves |

---

## 14. Known limitations

1. **Single-party Groth16 setup**: Mainnet circuit proving and verifying keys were generated in a single-party setup (`docs/SETUP.md`). `VERIFYINGKEY_INSECURE_TEST_SETUP` is `true` in `programs/vault/program/src/verifier/mainnet/*.vk.rs`.
2. **Single operator for `MM1` and `MM2` at launch**: Both market makers are operated by B2 during beta, so the launch operator sees both sides of every SKAS move.
3. **Public-end correlation on low-volume pools**: When both source and destination are public Solana addresses, fixed collection/hot wallets, public rebalancing between `MM1` and `MM2` (`apps/mm/src/ops.ts`), exact sum conservation, and multi-part payouts to a single destination address allow chain analysts to link entry and exit transactions (`docs/PRIVACY.md`).
4. **Audit status**: An independent external audit of the Solana program, the Groth16 circuits and `packages/settlement-crypto` is on the roadmap (`ROADMAP.md`); its scope is `docs/AUDIT_SCOPE.md`.
5. **Sender sees immediate spend of a direct payment**: In direct in-pool payments, the sender knows the output's commitment and blinding, so the sender can compute the output's nullifier and observe when that output is spent once (`docs/THREAT_MODEL.md`).
6. **Upgradeable program**: Mainnet program `E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6` (ProgramData account `FMRtDzwzMd6ESNbg4eJdi1FtG1EVqJcQRPpPdjSYNC9H`) retains a single-key upgrade authority held by the team, which can replace the program and authorizes `INIT_CONFIG` (tag 4) and `SET_LIMITS` (tag 5) (`programs/vault/program/src/config.rs`).
7. **SOL-only SKAS and adjustable pool limits**: SKAS currently settles native SOL only. The on-chain config account `CONFIG_PDA` (derived from the seed `config`) uses a 56-byte v2 layout (`version: u8` at `0`, `bump: u8` at `1`, zero padding at `2..8`, `treasury_owner: [u8; 32]` at `8..40`, `max_shield_lamports: u64` LE at `40..48`, `max_total_lamports: u64` LE at `48..56`; `programs/vault/program/src/config.rs`). `SET_LIMITS` (tag 5, 16-byte payload `max_shield_lamports || max_total_lamports` requiring `max_shield_lamports <= max_total_lamports`) safely extends v1 (40 bytes, default 1 SOL / 25 SOL) to v2 while preserving `treasury_owner`; `process_capped_deposit_ix` reads `(max_shield_lamports, max_total_lamports)` from `CONFIG_PDA` on every shield (`programs/vault/program/src/state.rs`).

---

## 15. Open problems

- **Multi-party Groth16 trusted setup ceremony**: Replace single-party keys for all five circuits (`docs/PRODUCTION_GATES.md`).
- **Independent market maker network**: Decentralize `MM1` and `MM2` across independent operators and replace public-chain rebalancing (`apps/mm/src/ops.ts`) with private or batched liquidity venues.
- **Cover traffic and denomination mixing for public exits**: Mitigate amount-sum and multi-part destination clustering when moving from public SOL to public SOL (`docs/PRIVACY.md`).
- **Self-sustaining relay fees**: Replace the subsidized stopgap fee relay (`apps/relay/src/index.ts`) with an in-circuit relay fee shared identically across all `vault_universal` paths (`docs/notes/skas-s1.md`).
- **Compact cross-group DLEQ proofs**: Reduce the 60,000-byte off-chain DLEQ proof (`packages/settlement-crypto/src/dleq.ts`) and eliminate the 250-bit scalar bound overhead if an algebraic cross-group construction becomes practical in browser WebAssembly.
- **Upgrade authority governance**: Transition the program upgrade authority to a multisig with timelock or make the program immutable after audit and ceremony (`docs/PRODUCTION_GATES.md`).
