# B2 · Production gates

The conditions B2 tracks before the mainnet beta's limits can be raised or
removed. Each open gate names what closes it. The README's "Not yet done"
list summarises the main ones.

## Open

- [ ] **Trusted setup ceremony.** A multi-party Groth16 setup for each vault
  circuit, with a public transcript and at least one honest contributor. Its
  verifying keys become the `ceremony-keys` feature, which does not compile
  until those keys exist. The mainnet keys come from a single-party setup by
  the B2 team (`docs/SETUP.md`). The `test-keys` feature (fixed public seed:
  anyone can forge proofs) is test-only and cannot compile with `mainnet`.
- [ ] **Independent audit.** Of the vault program, its circuits,
  `vault-prover` and the `packages/core` wallet, by an auditor independent of
  the authors, with every finding resolved or accepted in writing. Includes
  the privacy pool version the vault depends on. Scope: `docs/AUDIT_SCOPE.md`.
- [ ] **Legal review.** A written opinion for each jurisdiction of operation,
  covering the market makers, the fee relay, the vault and payment requests.
- [ ] **Compliance mechanism.** A designed and reviewed mechanism (for example
  viewing-key disclosure or screening of deposits).
- [ ] **Deposit limits.** The program enforces a per-shield and a total-value
  limit, stored in the config account and changed with `SET_LIMITS`, signed by
  the upgrade authority. Close with limits sized to the audit's risk
  assessment and a published process for changing them.
- [ ] **Upgrade authority plan.** The upgrade authority is one key held by the
  team, separate from the key that pays for deployments; there is no multisig
  and no timelock. Close with a multisig with a timelock, an announcement
  process for upgrades, and a point at which the program becomes immutable.
- [ ] **Monitoring.** Alerts on the vault's total value, rejected transactions,
  the fee relay's and market makers' balances and liveness, and unexpected
  program logs, with a runbook.
- [ ] **Extended operation.** The program, market makers, fee relay and
  wallets running for an agreed period and volume with monitoring, with no
  loss and no stuck note, and with recovery exercised from recovery phrases.
- [ ] **Patched tree crate.** The project carries a two-line patch of
  `spr-merkle-tree` 0.10.0 (`programs/vault/patches/spr-merkle-tree/`, checked
  by `scripts/check-patches.sh`): its tree capacity overflows on 32-bit
  targets. Close by dropping the patch once upstream fixes the overflow.
- [ ] **Snapshots at finalized.** `mirror export` reads the tree account and
  the listing at finalized commitment and cuts the snapshot at that slot.
  Close with a check against an RPC that answers confirmed and finalized
  reads with different states, so that a snapshot cannot hold a transaction a
  fork later drops.
- [ ] **Matching SDK release.** A published `@heliuslabs/spr` (and the Rust
  crates) whose program-transaction API matches the vault client, replacing
  the alpha SDK and the native builder bridge in `vault-prover`.
- [ ] **Tree rotation.** The program accepts only tree 0 (`VAULT_TREE`) for
  inputs and outputs. Before the tree can fill, the program needs a reviewed
  way to accept new trees, and to keep spending from old ones, under the
  upgrade plan.
- [ ] **Scan cost.** A wallet finds its payments by trying its address key and
  every index key in its window on every vault output, so sync time grows with
  all vault traffic, not with the wallet's own. Close with a measured bound at
  the expected volume, view tags or another way to skip most outputs, or an
  accepted written cost.
- [ ] **Mirror sync cost.** A wallet without a snapshot replays every tree
  transaction over its RPC. The apps start from a snapshot pinned by sha256
  and sync forward incrementally. Close with a measured bound at mainnet
  volume over the RPC a wallet will use, or by accepting the snapshot path.
- [ ] **Batch replay against a live forester.** The mirror applies nullifier
  batch updates with the pool's tree code; offline tests use synthetic batches
  in the program's event format. Close with a replay that compares both roots
  with the tree account across live batch updates.
- [ ] **Upgradeable privacy pool.** The privacy pool program is upgradeable by
  its authority, which could change what is checked or published for every
  vault note; the vault program is too (see the upgrade plan). Close with the
  pool's authority and upgrade policy reviewed and accepted in writing, or a
  pool that is immutable.
- [ ] **Pool operator powers.** The privacy pool's authority can pause a tree,
  only its forester processes nullifiers, and only it creates trees, so funds
  could stop moving at the operator's choice or if the operator stops. Close
  with those powers reviewed and accepted in writing, limits on them, or a way
  out that does not depend on the operator.
- [ ] **Mainnet assets.** Which mints have an asset registry entry and an SPL
  interface on mainnet, and who can add one (`scripts/mainnet-facts.ts` reads
  this). Close with that set reviewed and an accepted process for adding a
  mint.
- [ ] **One-time key specialist review.** The Curve25519 one-time key code
  (`programs/vault/program/src/onetime.rs`), including cofactor clearing on
  received points, needs a specialist cryptographic review.
- [ ] **Two-input transfers are distinguishable.** A two-input transfer has two
  nullifiers, so input count is public. Close by padding every transfer to two
  inputs or by accepting the leak in the threat model.
- [ ] **Sender sees the immediate next spend.** The sender of a payment built
  its output, so it can recognise when that note is spent (its nullifier
  appears). Close with a design that hides that spend from the sender, or an
  accepted entry in the threat model.
- [ ] **Fee relay trust model.** Sends and unshields go through the fee relay
  (`apps/relay/`, client in `packages/core/src/relay.ts`); shields are paid by
  the user's public account. Close with the relay's trust model written down
  (what it learns, how it is paid, what happens when it refuses).
- [ ] **Self-rescue.** Unshield offers "Pay the fee from my public account",
  which skips the relay. Close with that path tested end to end on mainnet.
- [ ] **Separate public and private traffic.** The apps read the public
  account's balances and submit private transactions through the same RPC
  from the same network address, so the RPC provider can link the two. Close
  with separate endpoints or network anonymity for the two kinds of traffic.
- [ ] **Same-machine attackers.** A program running as the same user can read
  the encrypted wallet file and try passwords offline, read the engine's memory
  while unlocked, replace unsigned binaries, and send work to the pool
  prover's loopback port. Close with an accepted written position, plus OS key
  storage for the state key and an authenticated prover port.
- [ ] **Code signing and signing identity.** The desktop bundle is ad-hoc
  signed and not notarised. Close with a decided signing identity, signed and
  notarised builds, and a check of the bundled binaries' signatures.
- [ ] **Automatic updates.** None. Close with signed updates and a rollback
  plan, or a documented manual update path.
- [ ] **Packaged-app size and unlock time.** Close with a size and unlock
  budget measured on release hardware, met or accepted in writing.
- [ ] **Supply chain.** Pinned dependencies (every package and binary by
  version and hash), a lockfile audit, and a container-based reproducible
  build that any machine can verify byte for byte (`docs/VERIFY.md`).
- [ ] **Upstream artifacts carry their builder's path.** Two pinned upstream
  artifacts in the desktop bundle, the zolana pool prover and the WebAssembly
  files of `@lightprotocol/hasher.rs`, contain the file path their builder
  compiled them under. They ship unchanged, each with one recorded exception
  in `scripts/anon-exceptions.json`. Close with upstream builds that do not
  carry it, or by building both from source reproducibly.
- [ ] **Diagnostic log in the engine.** The engine writes one line per bridge
  call (sequence, milliseconds since start, call, ok or error code, row
  count; no values, no wall-clock time) when `B2_DIAGNOSTIC_LOG` names a file.
  Close by compiling it out of release builds.
- [ ] **Reads before the initial sync.** The apps show "Syncing…" instead of
  private balances and Activity until the initial sync completes. Close when
  the engine marks each answer complete or not.
- [ ] **Asset list.** Token names and decimals come from a local file
  (`B2_ASSETS_FILE`); an asset not on it shows its short mint and raw units.
  Close with a fixed list for the real tokens of a release.

## Decided

- **Native prover component.** The pool's proof is made by a native prover;
  the vault proof also runs in the browser from the same Rust source as
  WebAssembly.
- **Token-2022.** Refused: the wallet refuses a Token-2022 mint with
  `TOKEN_PROGRAM_UNSUPPORTED` before any transaction is sent.
- **Request indices after a restore.** The apps offer only the reusable
  address; single-use requests stay in `b2-core` for tests. A wallet restored
  from the recovery phrase alone cannot know requests it issued that were never
  paid.

## Closed by design

- **Viewing key in the clear.** Every vault output shows a fresh one-time key
  derived from a fresh R; no address viewing key, claim or address appears in
  any transaction.
- **Indexer at spend time.** The wallet proves from a local mirror of the tree
  account, so no indexer learns the commitment or nullifier of the note being
  spent before the transaction lands.
- **Spending without the indexer.** Sync, scan, history, shield, send,
  unshield, confirmation and recovery use standard RPC methods only.
