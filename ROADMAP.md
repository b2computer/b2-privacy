# Roadmap

An ordered sequence of protocol and operational milestones. No dates or time estimates are assigned; progression depends on completing each preceding gate in [`docs/PRODUCTION_GATES.md`](docs/PRODUCTION_GATES.md).

1. **Public technical review of the initial release** — Gather independent cryptographic review of `docs/SPEC.md`, `vault_universal`, `packages/settlement-crypto`, and the on-chain vault program (`programs/vault/program/`).
2. **External security audit** — Complete an independent audit of the Solana vault program, the five Groth16 circuits, and the off-chain SKAS cryptography and client state machine, and publish the findings and fixes.
3. **Multi-party Groth16 trusted setup ceremony** — Run a public multi-party ceremony to replace the single-party mainnet-beta proving and verifying keys (`docs/SETUP.md`) across all five circuits and transition builds to `--features ceremony-keys`.
4. **Public-leg privacy hardening** — Address the structural causes identified in [`docs/PRIVACY.md`](docs/PRIVACY.md): replace single fixed collection wallets and public-chain rebalancing between `MM1` and `MM2`, prevent exact sum-conservation matching across public ends, and avoid multi-part sweeps converging on one public destination address.
5. **Independent market maker operators** — Move away from B2 operating both `MM1` and `MM2` so no single operator observes both sides of a SKAS move.
6. **Self-sustaining relay fee mechanism** — Replace the subsidized stopgap fee relay (`apps/relay/`) with an in-circuit relay fee shared identically across all `vault_universal` paths (`docs/notes/skas-s1.md`).
7. **SPL token support in SKAS and mainnet vault** — Extend mainnet vault caps and SKAS settlement beyond native SOL to classic SPL tokens (such as USDC).
8. **Upgrade authority transition and cap removal** — Move the single-key upgrade authority of program `E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6` to a timelocked multisig (or freeze upgrades) and lift the on-chain pool limits once all production gates are closed.
9. **Empirical blind privacy re-evaluation** — Run the blind test protocol in [`docs/PRIVACY.md`](docs/PRIVACY.md) at sufficient sample size ($N \ge 100$) under concurrent volume and publish the results.
