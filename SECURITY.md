# Security policy

## Reporting a vulnerability

**Never report security vulnerabilities in public GitHub issues, pull requests, or discussions.**

Use **GitHub Private Vulnerability Reporting** on this repository (Security tab -> Advisories -> Report a vulnerability) to submit details privately. Include:

- Affected component and file path(s)
- Minimal reproduction steps, proof of concept, or mathematical counterexample
- Impact assessment (funds at risk, privacy break, or denial of service)

Do not test exploits against live mainnet accounts belonging to other users. Reproduce issues on a local validator (`bash scripts/localnet.sh start`) or against unit tests.

## Scope

In scope for security reports:

- **On-chain vault program** (`programs/vault/program/`): proof verification, account validation, PDA authority checks, deposit caps (`state.rs`), config authority (`config.rs`), and CPI construction.
- **Groth16 circuits** (`programs/vault/program/src/circuits/`): under-constrained witnesses, soundness flaws, BabyJubjub arithmetic, forced-reveal binding, fee enforcement, or deadline checks.
- **SKAS cryptography and client** (`packages/settlement-crypto/`, `packages/settlement-client/`): DLEQ soundness/completeness, point validation, subgroup/torsion handling, nonce derivation, reveal encryption, and swap atomicity.
- **Core SDK and web wallet** (`packages/core/`, `apps/web/`): key derivation, keystore encryption, snapshot/pin verification, local note scanning, and RPC egress isolation.
- **Market maker, fee relay, and delta feed** (`apps/mm/`, `apps/relay/`, `apps/feed/`): double-spend or double-pay defects, session sealing, circuit breaker bypass, relay transaction validation, or chunk integrity verification.

## Bug bounty

Valid reports on these components are paid in SOL once the fix ships:

- **On-chain vault program** (`programs/vault/program/`)
- **Groth16 circuits** (`programs/vault/program/src/circuits/`)
- **SKAS cryptography** (`packages/settlement-crypto/`)

| Severity | Examples | Reward |
| --- | --- | --- |
| Critical | Theft or permanent loss of user funds; forged proofs; a break of SKAS atomicity | up to 5 SOL |
| High | Funds frozen; linking a sender to a recipient from on-chain data alone | up to 1 SOL |
| Medium | Weaker guarantees under conditions outside the documented limitations | up to 0.25 SOL |

Only reports submitted through GitHub Private Vulnerability Reporting qualify. The reward is set by severity and impact after the fix ships, and paid to a Solana address the reporter provides. Known limitations listed under "Out of scope" below do not qualify.

## Out of scope

The following are already documented known limitations rather than undisclosed vulnerabilities:

- **External review status**: No independent audit has been completed yet (see [`docs/AUDIT_SCOPE.md`](docs/AUDIT_SCOPE.md)).
- **Single-party Groth16 setup**: Mainnet beta verifying keys were produced by a single-party setup (`docs/SETUP.md`, `docs/CIRCUITS.md`). A multi-party ceremony is an open gate in `docs/PRODUCTION_GATES.md`.
- **Single operator for `MM1` and `MM2` during launch beta**: Both market makers are run by B2 in the launch phase (`docs/PRIVACY.md`).
- **Low-volume public-to-public correlation**: Timing, fixed collection/hot wallets, public rebalancing, exact sum conservation, and multi-part payouts to a single destination address are documented limitations in `docs/PRIVACY.md`.
- **Sender observing immediate spend of a direct payment**: Documented in `docs/THREAT_MODEL.md` and `docs/PRODUCTION_GATES.md`.
- **Mainnet beta pool limits (25 SOL per shield, 500 SOL total, adjustable with `SET_LIMITS`)** and **upgradeable program authority** (`docs/PRODUCTION_GATES.md`).
- **Denial of service against public rate limits or subsidized relay budgets** without bypass of `apps/relay/src/ledger.ts` or `apps/mm/src/service.ts` caps.
