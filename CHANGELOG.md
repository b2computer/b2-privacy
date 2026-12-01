# Changelog

All notable changes to the public B2 repository are documented here.

## Initial public release

- Source of the B2 Solana vault program (`programs/vault/`) with its five BN254 Groth16 circuits (`vault_universal`, `deposit`, `release`, `shield`, `unshield`), the core TypeScript SDK (`packages/core/`), SKAS cryptography (`packages/settlement-crypto/`), the SKAS client (`packages/settlement-client/`), the web wallet (`apps/web/`), the market maker (`apps/mm/`), the fee relay (`apps/relay/`) and the delta feed (`apps/feed/`), under Apache-2.0.
- Adjustable on-chain pool limits: `SET_LIMITS` (tag 5) and the 56-byte v2 `CONFIG_PDA` layout; entry-only add-funds and pay-a-`b2:`-address flows; market maker fee disclosures; SIL OFL 1.1 font notices.
- Protocol specification (`docs/SPEC.md`), architecture (`docs/ARCHITECTURE.md`), circuit inventory (`docs/CIRCUITS.md`), privacy analysis and blind test protocol (`docs/PRIVACY.md`), benchmarks (`docs/BENCHMARKS.md`), audit scope (`docs/AUDIT_SCOPE.md`) and reproducible build verification against the mainnet program (`docs/VERIFY.md`).
- Repository standards: `SECURITY.md`, `CONTRIBUTING.md`, `ROADMAP.md`, `CITATION.cff`, CI workflow, issue and pull request templates, Dependabot configuration and project logo.
