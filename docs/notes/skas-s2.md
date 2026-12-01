# SKAS (split-key atomic settlement) S2: off-chain cryptography

Package `packages/settlement-crypto` (`b2-settlement-crypto`): the wallet's and
the market makers' cryptography around the S1 lock notes. Pure TypeScript on
`@noble/curves`, `@noble/hashes`, `@solana/kit` and the pool SDK's Poseidon;
no network access and no Node API (it runs in a browser worker, T11). Call
`ready()` once before anything that hashes with Poseidon.

S1 ([skas-s1.md](skas-s1.md) and its circuit code) is the source of truth
for every encoding shared with the circuit; the test vectors are checked
against S1's own code (the Rust helper) and, on localnet, against S1
transactions the program accepted.

## 1. API

| Function | What it does |
| --- | --- |
| `deriveShare(seed, index)` | s = (HKDF-SHA256(seed, salt, info, 64 bytes) mod (2^250 − 1)) + 1 |
| `randomShare()` | the same mapping over 64 random bytes |
| `sharePublic(s)` | S_ed = s·B (32 bytes), S_bj = s·Base8 |
| `proveDleq(s, context)` / `verifyDleq(S_ed, S_bj, proof, context)` | the cross-group proof (section 4) |
| `acceptShare(S_ed, S_bj, proof, context)` | validates both points and the proof; throws otherwise |
| `validatePoint("ed25519" \| "babyjub", bytes)` | section 3 |
| `splitKeyAddress(U_ed, M_ed)` | J = U + M as a Solana address; refuses the identity and small order |
| `combineScalars(u, m)` | x = (u + m) mod L |
| `signWithScalar(x, message)` | section 5 |
| `scalarSigner(x)`, `signTransactionAsJ(transaction, x)` | a kit signer for J, and J's signature on a compiled transaction |
| `encryptReveal(s, P, k?)`, `decryptReveal(reveal, ρ, S_bj)`, `dummyReveal()` | section 6 |
| `newAuthCode()` | w (31 random bytes) and W = Poseidon(w) |
| `lockOwner(terms)` | the lock hash, section 7 |
| `lockNullifier(opening)` | the SPR nullifier of a lock note, section 7 |

`packages/core`'s S1 helpers `lockPoint`, `lockHash` and `openReveal` now
call this package instead of the vault helper, so there is one TypeScript
implementation; S1's Rust helper operations stay, as the circuit's side.

## 2. Groups, fields and encodings

| | |
| --- | --- |
| Ed25519 | base point B, prime order L = 2^252 + 27742317777372353535851937790883648493; points as the standard 32-byte encoding |
| BabyJubjub | EIP-2494, a = 168700, d = 168696 over the BN254 scalar field p; generator G = Base8, prime subgroup order r |
| BabyJubjub point, packed | circomlib `packPoint` (S1's reveal encoding): y little-endian, top bit of byte 31 set when x > (p − 1)/2 |
| BabyJubjub point, in lock terms | x then y, 32 bytes each, big-endian (S1's `VaultLockTerms`) |
| Field elements, hashes | 32 bytes big-endian |
| Ed25519 scalars in signatures and DLEQ responses (z_ed) | 32 bytes little-endian |
| Poseidon | the pool SDK's (circom parameters), which `packages/core/src/keys.ts` initializes and the S1 circuit uses |

## 3. Validation of a counterparty's points

- Ed25519: 32 bytes; decoded strictly (y < p) and re-encoded to the same bytes;
  on the curve; not the identity; `isTorsionFree` (no component of order 2, 4 or 8).
- BabyJubjub: 32 bytes packed; y < p; no sign bit on x = 0; re-encodes to the
  same bytes; on the curve; not the identity; r·P = identity.
- A share is accepted only with a valid DLEQ proof (`acceptShare`).

## 4. The cross-group DLEQ proof

Statement: S_ed = s·B and S_bj = s·Base8 for one s with 0 ≤ s < 2^250.
Construction of the Bitcoin–Monero atomic swap (arXiv 2101.12332, section 3.5),
over n = 250 bits b_i of s:

- Commitments per bit: C_i = b_i·B + r_i·H_ed and D_i = b_i·Base8 + s_i·H_bj,
  with blinders chosen so that Σ 2^i r_i ≡ 0 (mod L) and Σ 2^i s_i ≡ 0 (mod r).
  The verifier checks Σ 2^i C_i = S_ed and Σ 2^i D_i = S_bj.
- A ring signature per bit (two members, AOS), across both groups with one
  challenge: member 0 proves C_i = r_i·H_ed and D_i = s_i·H_bj, member 1
  proves C_i − B = r_i·H_ed and D_i − Base8 = s_i·H_bj. The same challenge in
  both groups forces the same member, so the same bit, in both. Responses are
  z_ed mod L and z_bj mod r.
- Commitments travel as eighths, C'_i = C_i/8 and D'_i = D_i/8; the verifier
  multiplies by 8, so every commitment it uses is in the prime-order subgroup
  without a per-bit subgroup check.
- Fiat–Shamir: base = SHA-256("b2/settlement/dleq/v1" || u32be(|context|) ||
  context || S_ed || S_bj packed || u32be(250)). The challenge after member m
  of bit i is the leading 16 bytes (128 bits, big-endian) of
  SHA-256(base || u32be(i) || u8(m) || C'_i || D'_i || A_ed || A_bj packed),
  where A are member m's commitments. `context` is the caller's session id.

Generators, nothing up the sleeve:

- H_ed = RFC 9380 `edwards25519_XMD:SHA-512_ELL2_RO_` hash-to-curve of the
  message "generator" with DST "b2/settlement/dleq/v1/H_ed" (cofactor cleared):
  `608d03b2216462fbcc489233d5a2351f085d941385bbe3b5dc1b4238aa4e2477`.
- H_bj = the smallest counter c = 0, 1, … for which y = SHA-256("b2/settlement/dleq/v1/H_bj"
  || u32be(c)) mod p is the y of a curve point (x with sign bit 0), times 8,
  not the identity:
  x = 8119906491847007553912113581142924495678473734220824996119671747609536645876,
  y = 2584649109173042747365843669488390474518400898170419948707602684295611959473.

Proof layout, per bit (240 bytes): C'_i (32) || D'_i x (32, BE) || D'_i y (32, BE)
|| e_0 (16) || z_ed for members 0 and 1 (32 + 32, LE) || z_bj for members 0
and 1 (32 + 32, BE). **Size: 250 × 240 = 60,000 bytes.**

## 5. Split key and signing

J = U_ed + M_ed (refused if the identity or of small order), base58 as a
Solana address. The signer for J holds x = (u + m) mod L and signs as
standard Ed25519 with A = J:

- r = SHA-512("b2/settlement/nonce/v1" || x as 32 bytes LE || message) mod L, R = r·B;
- S = (r + SHA-512(R || A || message)·x) mod L; the signature is R || S (S 32 bytes LE).

Verified by noble and WebCrypto over 1,000 random keys (T5) and by the
Solana runtime on localnet (T6, and every sweep in T10).

## 6. Reveal (as S1)

To P = ρ·Base8: R = k·Base8, c = (s + Poseidon(x, y)) mod p with (x, y) = k·P;
64 bytes: R packed (32) || c (32, BE), the layout of S1's transfer instruction.
Decryption: (x', y') = ρ·R, s = (c − Poseidon(x', y')) mod p, accepted only if
1 ≤ s < 2^250 and s·Base8 = S_bj. A dummy reveal (ordinary transfers) is
r·Base8 for a uniform r mod r, and a uniform c mod p.

## 7. Lock notes (as S1)

- H_c = Poseidon(S_c.x, S_c.y, P_c.x, P_c.y), H_r = Poseidon(S_r.x, S_r.y, P_r.x, P_r.y),
  owner = Poseidon(DOMAIN_LOCK, H_c, H_r, W, T1, T2, O_r, fee_bps), DOMAIN_LOCK = "vltlockh" as u64.
- W = Poseidon(w) for w = 31 random bytes.
- `lockNullifier({ claim, amount, asset, blinding, treeId, vaultOwnerHash })`:
  data_hash = Poseidon("DATA" as u32, Poseidon(tag, claim)) with tag the leading 8
  bytes of SHA-256("account:VaultTerms") (the `VaultTerms` state
  discriminator); the note's commitment by the SDK's `ownerUtxoHash` under the
  vault PDA's owner hash; the nullifier Poseidon(utxo_hash, blinding, 0) under
  the vault PDA's zero nullifier key. Either party computes it from the note's
  opening and watches for it.

## 8. Domain tags

| Tag | Use |
| --- | --- |
| `b2/settlement/v1` | HKDF salt of `deriveShare` (info "share" \|\| u32be(index)) |
| `b2/settlement/dleq/v1` | DLEQ transcript |
| `b2/settlement/dleq/v1/H_ed`, `b2/settlement/dleq/v1/H_bj` | the DLEQ generators |
| `b2/settlement/nonce/v1` | signing nonce |
| `vltlockh` | S1's DOMAIN_LOCK |

## 9. Measurements

`evidence/s2/node.json` (`scripts/s2-measure.ts`) and `evidence/s2/browser.json`
(`apps/web/tests/settlement-worker.test.ts`, a module worker in headless Chromium).

| | Node | Browser (Chromium worker) | Target |
| --- | --- | --- | --- |
| DLEQ proof | 60,000 bytes | 60,000 bytes | < 100 KB |
| Prove (median) | 332 ms warm (cold run 502 ms) | 105 ms (3 runs: 114, 95, 105) | < 2 s |
| Verify (median) | 438 ms warm (cold run 422 ms) | 105 ms (3 runs: 105, 103, 108) | < 2 s |

All within target.

## 10. Where it follows S1 rather than the original S2 design

- The reveal nonce k is drawn from [1, 2^250), not [1, r): the S1 circuit
  decomposes k into 250 bits, so a larger k would make a CLAIM unprovable.
- HKDF's 64 output bytes are read as a big-endian integer (the original design does
  not name a byte order).
- DLEQ challenges are 128 bits; commitments travel as eighths and BabyJubjub
  commitments uncompressed (section 4).
- `lockNullifier` takes the vault PDA's owner hash, which depends on the
  program ID, as part of the opening.
