# B2 · Threat model

Scope: the vault program, the wallet (`packages/core`) and the local services
around them: what each party learns, the trust assumptions, and the checks
that hold them. The SKAS settlement layer (market makers, fee relay,
split-key addresses) is specified in [SPEC.md](SPEC.md), and what it leaks is
in [PRIVACY.md](PRIVACY.md). Open items are in
[PRODUCTION_GATES.md](PRODUCTION_GATES.md). Statements marked _(tested)_ are
covered by the repository's tests.

## System

| Part | Where | Role |
|------|-------|------|
| Wallet (`packages/core`) | user's machine | Holds the mnemonic. Derives the main key (i = 0), one-time keys (i ≥ 1, SLIP-0010 `m/44'/501'/i'/0'`), a vault secret per index, one reusable address per seed, requests, and builds every transaction. |
| Vault program (`programs/vault/program`) | chain | Owns all vault UTXOs through one PDA (seeds `[b"vault"]`). Verifies the program proof, checks the account list, and signs the privacy pool's `transact` for the PDA. Instructions: deposit, transfer, release (shield and unshield are the deposit and release tags with a public settlement). |
| Privacy pool (Solana Privacy Rings, `ring1GaL…`) | chain | Commitment tree, nullifier tree, confidential outputs, and the privacy proof. |
| `vault-prover` | user's machine | Builds the program transaction, proves the program circuit (Xark Groth16), and does the Curve25519 arithmetic of one-time keys (derive, recognize, decrypt). Talks to nothing but stdin/stdout. |
| Local prover | user's machine | Proves the privacy pool's circuit. No proving request leaves the machine. |
| Indexer (Photon) | service | Serves tagged transactions, Merkle and non-inclusion proofs. |
| Sponsor | service | The only signer of transfers and releases, and the fee payer of everything the wallet sends. |

A vault UTXO is a privacy-pool UTXO owned by the vault PDA whose data holds
`claim = Poseidon(TAG_CLAIM, secret)`, where `TAG_CLAIM` is the ASCII bytes
`vltclaim`. A request's or change's secret is derived per index with the key
`vault/secret/v1`; the reusable address's secret from the seed with
`vault/address/secret/v1`. No circuit constant or derivation label names the
brand. Spending one needs the secret behind its claim (each input its own) and
the vault program, because only the program can sign for the PDA. The PDA's
nullifier secret is 0: anyone who knows a vault UTXO's hash and blinding can
compute its nullifier.

### Addresses and one-time keys

A wallet has one reusable address, `b2:` + base58(3 || V || C || checksum):
C is the claim of the address secret, and V = v·G is a viewing key on
Curve25519, the curve of the pool's X25519 viewing keys, with v derived from
the seed with `vault/address/view/v1`. Anyone may pay the address any number
of times.

No vault output shows V, or any request's viewing key. For every vault output
(deposit, payment, change, zero-value, release change) the sender picks a fresh
r, publishes R = r·G and encrypts the output to the one-time key V' = V + h·G,
with h = SHA-256(`vault/onetime/v1` || 0x04 || u(r·V)) mod n. The output's
clear viewing-key field is V'. Only the holder of v computes the same h from
v·R, so only it can tell that V' is its own, and it decrypts with v + h. A
version 2 request is paid the same way, its viewing key standing in for V;
change uses the sender's next index's key.

R travels as a 33-byte message per vault output inside the pool's transact
data, tagged with the vault PDA. The vault program passes each R to its
circuit as a public input, so R is bound twice: by the pool's external-data
hash and by the vault proof. The claim C stays inside the encrypted payload;
neither C nor anything computed from C alone is a public input or appears in a
transaction.

## What each party learns

### The public (chain and indexer data)

| Transaction | Visible | Hidden |
|-------------|---------|--------|
| Pool deposit (public SOL into the main key) | Depositor's main address and amount. | — |
| Vault deposit | Depositor's main address (signer), the sponsor, the vault PDA as owner tag, the vault output's one-time viewing key and its R, the depositor's main viewing key (its change output), time, compute units. | Amount, claim, the recipient's address or request, whether two deposits pay the same recipient. |
| Transfer | The sponsor (only signer), the vault PDA (both owner tags), two fresh one-time viewing keys and their R values (payment and change), one or two nullifiers, the root index it proved against, time, compute units. _(tested: no participant address, signing key, nullifier key or owner hash in its bytes; no address's V, x(V), C or address string, nor any 16-byte window of them)_ | Amounts (including a zero payment), claims, which vault UTXOs were spent, who paid whom, whether two payments go to the same address. |
| Release | The sponsor, the vault PDA, the payout's one-time address (owner tag) and its viewing key, the change's one-time viewing key and R, one nullifier, root index, time. | Amounts, which vault UTXO was spent, the link from the one-time address to any main wallet. |

- Within a kind, transactions look the same: bytes, accounts, signers, circuit,
  payload sizes and log template are identical for a positive and a zero
  payment, and for a partial and a full release; compute units vary within each
  group about as much as between them _(tested)_.
- The number of inputs is public: a two-input transfer has two nullifiers, one
  more account, and its own circuit.
- Payments to one address do not look alike _(tested)_: every R and every
  clear viewing-key field is different, and pairs of payments to the
  same address share rare byte windows no more often than pairs to different
  addresses.
- A spend's bytes do not point at the transaction that created what it spends
  _(tested)_: no rare 16-byte window with 4 or more varying bytes is shared
  with the creator, and rare windows of any kind are shared with the creator no
  more often than with unrelated transactions of the same type. The only rare
  windows a spend and its creator share are fixed structure (the vault PDA as
  owner tag, payload headers) plus a byte or two that match by chance.
- The candidate set of a spend is every vault UTXO in the root it proved
  against; UTXOs appended later are excluded, and nothing else is _(tested)_.
  Spent UTXOs cannot be excluded because a nullifier does not say what it spends.

### A payer who deposits (Alice)

- Knows its deposit's vault UTXO (hash and blinding), so it computes that UTXO's
  nullifier and learns which transaction spent it, and when _(tested)_.
- Learns nothing past that spend: the spender's outputs have fresh blindings
  from the spender's own seed; Alice's every derivation fails to produce their
  nullifiers, and she cannot single out their later spend _(tested)_.
- Learns the address or request it paid (V and C), which it was given.

### A sender to an address

Learns three things: the address (V and C, which it was given), the output it
created (amount, blinding, commitment, one-time key, R), and when that output
is subsequently spent (it computes the output's nullifier and watches for it). It does
not learn the recipient's main wallet, the address's other payments (telling
whether another output's V' belongs to V needs v or that output's r), or
anything after that spend: the spender's outputs have fresh blindings and
fresh one-time keys. A sender can make an output to the address's one-time key
with a claim of its own, a mismatching payload, or zero value; the wallet
ignores the initial two and counts the third as zero _(tested)_.

### A holder of v (the address's viewing secret)

Can recognize and decrypt every payment ever made to the address: amounts,
times, commitments, and so when each is subsequently spent. It cannot spend them (that
needs the address's spend secret), cannot see requests or change (they use
per-index keys), and learns nothing past that spend of each payment. v is
derived from the seed and never leaves the wallet; there is no export.

### A payer who transfers inside the vault

Knows the payment UTXO it created (hash and blinding, since it built it), so
like a depositor it can recognize the payment's spend. It does not learn the
recipient's main wallet or any address: an address or a vault request is a
claim and a viewing key.

### The recipient (Bob)

Learns the amount and that it came through the vault. From a deposit, the
depositor's main address is public anyway; from a transfer, nothing names the
payer.

### The sponsor

Signs and pays for every transfer and release, so it sees each before it lands
and can delay or refuse (censor) it. It learns nothing the public does not,
except what the channel to it reveals (on localnet: nothing; in production:
network metadata, see the gates).

### The indexer

Sees every query and the address it comes from.

- **Sync, balance and recovery** reveal nothing wallet-specific _(tested)_.
  Vault sync and balance make one kind of request, the vault tag's
  transactions, the same for every wallet; the wallet then tries its address
  key and its index keys on every vault output locally, so the cost of a scan
  grows with every vault output ever made. Recovery adds a chain-wide read:
  the pool tree's signature list (RPC) and every one of those transactions by
  signature. Spent status comes from the wallet's own nullifiers matched
  locally; no sync request carries a nullifier, UTXO hash, leaf index, viewing
  key, R, one-time key, claim or address of the wallet.
- **At spend time** the indexer learns nothing about the coin before the
  transaction lands _(tested)_; see "Spending from a local mirror". On the
  test-only old path, it learns which coin is being spent, before the
  transaction lands _(tested)_. On that path, by default the SDK sends the coin's
  commitment to the local prover's `/indexed` endpoint, and the prover (started
  with `Prover indexer: http://127.0.0.1:8784`) asks the indexer for that
  commitment's Merkle proof and for the nullifier's non-inclusion proof. With
  proofs fetched in the client instead, the same two requests come from the
  wallet: `getMerkleProofs` names the UTXO hash, `getNonInclusionProofs` the
  nullifier. The Merkle request accepts 16 leaves at once (the real one and 15
  decoys) and the spend still works, but the non-inclusion request still names
  the one real nullifier, and the nullifier is what the transaction publishes.
  So decoys in the Merkle request do not hide the coin from the indexer.
- It cannot steal: proofs are checked on chain against on-chain roots. A
  dishonest indexer can withhold data (deny service) or serve a stale root.

### Provers

Both provers see every secret of the transaction they prove. The privacy
pool's prover receives the whole witness when the client fetches proof data
(the input UTXO with its blinding, its Merkle path and leaf position, its
nullifier), and the commitment plus the witness when it fetches proof data
itself. Both run on the user's machine; a remote prover would learn
everything and is forbidden.

### Whoever controls the program or the keys

- The upgrade authority can replace the vault program and take every vault UTXO.
- Anyone who knows a circuit's setup randomness can forge its proofs. The
  mainnet keys come from a single-party setup (`docs/SETUP.md`). The test keys
  come from `zolana zk compile --test`, whose randomness is a fixed public
  seed: anyone can forge a release of every vault UTXO with them. They exist
  only under the `test-keys` feature, which a `mainnet` build refuses to
  compile with _(tested)_.

## Trust assumptions

1. The Groth16 setup of each circuit (vault program and privacy pool) was not
   subverted. The vault program's keys come from a single-party setup (`docs/SETUP.md`).
2. The privacy pool, its circuits and the vault program are correct. An independent audit is on the roadmap; its scope is `docs/AUDIT_SCOPE.md`.
3. The vault program's upgrade authority does not act against users.
4. The user's machine is not compromised: it holds the mnemonic and runs both provers.
5. Randomness for blindings, seeds and the mnemonic is good.
6. The indexer serves correct data (or the wallet notices: a wrong Merkle path
   or root fails on chain).
7. The sponsor is live and does not censor.

## Tampering by a relayer

Whoever carries a proven transaction to the chain (the sponsor, or a relayer)
can change any byte before sending it. For one transfer and one release, every
field of the instruction data outside the two proofs was changed, one at a time,
and sent with preflight off _(tested)_: the instruction tag, the
vault bump, expiry, transaction viewing key, salt, an added public withdrawal,
data hash, ring data hash, each output's commitment, owner tag, last ciphertext
byte and viewing-key prefix, an added message, the private transaction hash, the
circuit id, the input nullifier, its tree index, and both root indices. The
chain refused every one; none landed. With one-time keys, changing a
payment's R, changing its clear viewing-key field, or swapping the R values of
its two outputs are all refused on chain _(tested)_. The vault program refuses a changed tag or
private transaction hash (its proof no longer verifies), a changed bump, and any
public leg. The privacy pool refuses everything in the external data (its hash
is bound into the pool's proof), a changed nullifier, circuit id or UTXO root
index (the pool's proof fails), an out-of-range tree index and a stale nullifier
root. In particular, an output's encrypted payload and its viewing-key prefix are
bound: a relayer cannot re-point a payment to another viewing key. Each R is
bound by both proofs.

## Program checks

The vault program refuses, before any CPI: a vault bump other than the PDA's;
any signer other than the sponsor (and, for a deposit, the depositor); an
account count other than the instruction's exact count; a privacy program,
System Program or tree (input or output) other than the expected one; an owner
signer or vault PDA out of place; more than one tree context, a public leg, or
other than two outputs; an input count its circuits do not cover; other than one message per vault
output, each tagged with the vault PDA and holding a 33-byte key; and a proof
that does not verify for the vault's owner hash and the messages' R values. Instruction data parsing
returns errors and never panics _(tested by fuzzing)_.

The circuits require: each input owned by the vault and opened by its own
secret; two inputs distinct; every input moved into the change and the payment
moved out of it, with the change equal to the declared amount, so outputs sum
to inputs and amounts stay within 64 bits; for a release, a positive payout.
After proving, changing any output's commitment or owner tag breaks the
privacy proof _(tested)_.

## Wallet rules

- Each index serves once: as a request, a change, or a payout. A second request
  at a used index is the typed error `REQUEST_INDEX_USED`. The used set is kept
  in the state store and relearned from the chain.
- A viewing key appears in at most one output _(tested)_:
  vault outputs show fresh one-time keys, and change and payouts take fresh
  indices. Main keys are the exception: a deposit's change goes to the
  depositor's main key. A version 2 request is paid once: the wallet that paid
  it refuses to pay it again (`REQUEST_ALREADY_PAID`). Since outputs no longer
  show a request's viewing key, another wallet cannot tell that it was paid.
- An address is paid any number of times. A vault output is accepted only if
  its one-time key derives from R with the wallet's key, its decrypted fields
  recompute to its commitment on chain, and its claim is the key's.
- Deposits come from the main key, including deposits to the wallet's own vault
  request: that is how funds enter the vault. The deposit is public; the vault
  breaks the link after it.

## Limits

- Deposits are public: the depositor's main wallet and the time are visible,
  and the depositor learns when its deposit is spent.
- The anonymity set is the vault's UTXOs in the root a spend proves against.
  On a quiet vault, timing narrows it; there is no decoy scheduling.
- The root index tells how old a proof is when it lands.
- A two-input transfer is distinguishable from a one-input transfer.
- A release names its payout's one-time address. Spending that payout onward
  is an ordinary private transfer from that key.
- Recovery from the mnemonic alone finds what is on chain: requests issued but
  never paid leave no trace, so a restored wallet may issue such an index again,
  and more than 19 consecutive unpaid indices end the scan before later ones.
  Keeping the state store avoids both.
- At spend time the indexer does not learn the coin being spent. On the
  vault's RPC-only path the wallet makes no indexer call for sync, scan,
  history, spend or confirmation; an indexer still used by pool-level code
  outside the vault sees only what that code asks. The RPC
  still sees the requester's network address and that a client read the whole
  tree.
- The program is fixed to tree 0; when it fills, the vault cannot move to a
  new tree without an upgrade.
- Scanning costs grow with every vault output: each wallet tries its address
  key and every index key in its window on each one. The privacy pool and the
  vault program are upgradeable by their authorities, which could change any of
  this.
- An address is static: whoever was given it can pay it, and keeps the
  ability. There is one per seed; a new address needs a new seed.
- No compliance mechanism. Deposit limits are enforced on chain (see the gates). Assets: SOL and classic SPL Token mints with a pool SPL interface; Token-2022 is refused.

## Tokens

### Shielding and unshielding a token

A **shield** (deposit instruction with a public SPL or SOL settlement) shows the
mint, the SPL interface, the source token account, the amount, and the depositor
as a signer. The vault outputs still use one-time keys; the asset id lives only
in the encrypted payload and the commitment.

An **unshield** (release with a public withdrawal) shows the mint, the SPL
interface, the recipient's associated token account (created in the same
transaction when missing), and the amount. Fees and rent are paid in SOL by the
sponsor. The spent vault UTXO's asset is bound by the unshield circuit to the
public transfer.

A **private transfer** has no public settlement. Across single-input
transfers of SOL and of two token mints _(tested)_:

- **Identical across assets:**
  - the accounts each outer and inner instruction receives, in order, with every per-transaction address replaced by a placeholder
  - data length per instruction, number-free logs, signature count
  - zero token-balance entries
- **Account order:** one rule (fee payer, signers, writable, then address order) reproduces every message's account list.
- **Overlapping ranges:** size, compute units and the lamport change of each account overlap for every pair of assets.
- **Mints absent:** neither mint, nor any 16-byte window of one, appears in the bytes or logs.

### Requests a wallet makes for tokens

- **Every sync** (recovery, balance, scan) also reads the pool's asset registry: one `getProgramAccounts` of every registry record, filtered only by the record's size and discriminator. It is the same request for every wallet, whether or not it holds tokens, and never names a mint or an asset id. A private `send` names no asset in any request either; only a shield or an unshield reads its mint account, and both publish the mint anyway.
- **History** reads the raw transaction of every vault-tagged transaction, in chain order, the same set for every wallet. It caches them on disk (public data only), so it fetches only new ones. From each transaction's vault instruction it takes the public leg (a deposit or a withdrawal, and its account): it labels a shield or an unshield, and names the shield's depositing account or the unshield's payout account.

Neither request carries any value of the wallet _(tested)_.

### Small-order components of one-time keys

When the wallet multiplies a received point (an output's R, or a transaction's
viewing key) by an unclamped scalar, it uses `(k/8 mod n)·(8·P)`, so the
product does not depend on any small-order component of P. The all-zero
shared-secret rejection stays.

A test sends crafted outputs through the wallet's real scan
(`scanVaultOutputs`: helper scan, decryption, commitment and claim check). It
uses two recipients whose scalars differ modulo 8 (4 and 5), each with a real
shielded output, and tries each of the eight small-order points T (identity
included) in three ways:

| Case | What changes | Result for both recipients |
|------|--------------|----------------------------|
| (i) | R + T | Accepted for all 8 points; the shared secret is the same for all 8. |
| (ii) | Transaction viewing key + T, with a ciphertext made for those published bytes | Accepted for all 8 points; the shared secret is the same for all 8. |
| (iii) | Transaction viewing key + T, with the honest ciphertext | Accepted only for the identity. The key derivation hashes the published key bytes, so any other T gives a different key stream, the decrypted fields do not match the commitment, and the output is dropped. |

So a small-order component changes neither the shared secret nor the decision
when the ciphertext matches the published bytes. A relayer that alters only
the published key makes the recipient drop the output. That is a
denial-of-service on that output, not a key leak, and the result does not
depend on the recipient's scalar modulo 8.

## Spending from a local mirror

The wallet keeps a mirror of the pool tree account's UTXO tree and nullifier
tree, built only from chain-wide reads: the tree account's signature list, each
of those transactions, and the tree account itself. It shares one transaction
cache with `history()`. It computes the Merkle inclusion proof and the
nullifier non-inclusion proof itself, against the newest root in the account's
history, and gives them to the local prover. Vault spending makes no
`getMerkleProofs` or `getNonInclusionProofs` call; the old path, where the
prover fetches proof data, is only behind a test-only connection switch.

### What each party learns at spend time

Every request from the send call to confirmation, and every outbound request
of the prover process, is a chain-wide read, a blockhash read, submission,
confirmation or the local prover, for one-input transfers, two-input transfers
and releases of SOL and of tokens. No other request names a leaf, UTXO hash,
leaf index, nullifier, nullifier PDA, viewing key, R, one-time key or address
of the wallet. The wallet makes no call to the two proof endpoints, and the
prover makes no outbound request _(tested)_.

- **The indexer** sees only chain-wide reads: the vault-tag query, every
  tree transaction by signature, and (on the initial spend after opening) the
  registry. From submission on, it also sees the confirmation query, which
  names the finished transaction's signature. It no longer learns which coin is
  spent before the transaction lands. With the old path switched on, the same
  logger shows the prover asking the indexer for the leaf's Merkle proof and
  the nullifier's non-inclusion proof.
- **The RPC** sees the tree listing (`getSignaturesForAddress` until the last
  signature the mirror knows), the new tree transactions, the tree account,
  the blockhash read, the finished transaction and its status queries.
- **The sponsor** still signs and pays for the finished transaction and learns
  nothing more than before. It is sent nothing of the coin before then.
- **The local prover** receives the whole witness: leaf, Merkle path, leaf
  index and nullifier. A wallet refuses to prove with any prover whose URL is
  not loopback (127.0.0.1 or ::1): `PROVER_NOT_LOCAL`, before anything is sent
  _(tested)_.

### What they still learn

- Each spend starts with a sync of the tree from the same network address,
  shortly before the submission. Without a separate channel per request, an
  observer of both can link "this client synced" with "a spend was submitted".
- The indexer and the RPC see the requester's network address, and the timing
  and size of every read.
- The vault-tag query, the registry read and the whole-tree reads say that the
  client uses the vault.
- After a release, `vaultRelease` syncs the payout key once the release is
  confirmed, and that sync names the payout key. It
  falls outside the spend window. `prepareVaultRelease` and
  `sendPreparedVault` do not do it.

### Mirror integrity

After each sync the mirror's UTXO root and nullifier root, with their whole
histories, must equal the tree account's. If they don't, the wallet reads every
transaction again once and then fails with `MIRROR_MISMATCH` without sending
anything _(tested: a changed cache entry is repaired and the spend lands; an
RPC proxy that alters one transaction ends in `MIRROR_MISMATCH` with 0
submissions)_. An RPC that lies about the transactions and the account
consistently can, at most, make the chain reject the proof, because the program
checks the roots against its own account. So a malicious RPC or indexer can
deny service but cannot make the wallet spend a wrong coin.

Expiry: if the root a transaction proves against leaves the history before it
lands, the transaction fails on chain. The wallet then syncs, proves again and
resubmits once _(tested)_. A coin whose nullifier is queued
or already in the nullifier tree is refused with `ALREADY_SPENT` before
anything is sent: tested on chain for a queued nullifier, and at unit level
for a nullifier in an applied batch (the local validator runs no forester).

## Without the indexer

Vault sync, scan, history, spend, confirmation and recovery talk only to a
standard Solana RPC (and the loopback prover for spends). They no longer call
the indexer. Scan and history come from the tree-transaction cache the mirror
already keeps; confirmation is the validator's signature status
(`getSignatureStatuses`), with `CONFIRM_UNKNOWN` when status is unavailable and
resolution on the next sync so a coin is not spent twice _(tested)_.

### What the RPC provider learns

- Every tree listing, every tree transaction the wallet fetches, the tree
  account, registry reads, blockhash and fee reads, each finished transaction
  and its status by signature _(tested)_.
- That a client uses the vault (the same chain-wide reads every wallet makes).
- The requester's network address, and the timing and size of every read.
- Nothing that names a key, address, secret, commitment, nullifier, R,
  one-time key or leaf index of the wallet before a transaction lands
  _(tested)_: those appear only in the public data of finished transactions,
  as before.

A dishonest RPC that alters one transaction is caught: the wallet ends in
`MIRROR_MISMATCH` and sends nothing _(tested)_. An RPC
that lies about both the transactions and the account consistently can still
only deny service; the program checks roots on chain.

### What a snapshot provider can and cannot do

A snapshot is public chain data only: the tree account's transactions and the
leaves and queued values the mirror derives from them (format version 1,
`docs/SNAPSHOT_FORMAT.md`). Two wallets that export at the same tip get the
same file; the file holds no key, address or secret of either _(tested)_.

- **Can:** speed up an initial sync. Import is checked against the live tip: both
  roots must equal the tree account's, and every leaf and queued value must
  match the transactions in the file. A wallet then fetches only what landed
  after the snapshot _(tested)_.
- **Cannot:** make the wallet accept a wrong tree. One leaf changed, one
  transaction body altered, one transaction removed, or a truncated file: each
  is `SNAPSHOT_REJECTED`, the snapshot is discarded, and the wallet rebuilds
  from the chain _(tested)_. A provider that serves a
  consistent lie about both the file and what the RPC will later return is the
  same case as a lying RPC: at most a denial of service.

The indexer is not required for vault operation. The pool-level `pay` and
`spend` functions still use it; they are outside the vault path.

## Desktop app

The desktop app (`apps/desktop/`, Electron) wraps the same engine. What it
adds:

### The password and the wallet file

- The recovery phrase (24 BIP39 words, the format b2-core uses) is shown
  once, at creation. It is stored only in `wallet.b2key` in the app's
  user-data folder, encrypted with AES-256-GCM under a key that Argon2id
  derives from the user's password (64 MiB memory, 3 passes, a random
  16-byte salt; `@noble/hashes` 2.4.0, pure JavaScript). The same file holds a
  random state key that encrypts the wallet's synced state (notes, amounts,
  pending spends), one AES-256-GCM file per entry. The private address is kept
  in the clear beside the ciphertext, for the unlock screen; the transaction
  cache holds public chain data only.
- Anyone who copies the folder can try passwords offline. Each guess costs one
  Argon2id evaluation; a weak password falls anyway. The app asks for at least 8
  characters and does not rate them.
- While unlocked, the phrase, b2-core's keys and the state key are in the
  engine's memory (the main process). Locking destroys the keys and zeroes the
  state key, but the phrase is a JavaScript string and stays in the heap until
  the garbage collector reuses it. Nothing secret is logged (`app.log` holds
  event names and error codes).

### What another program on the same machine can reach

- A program running as the same user can read the user-data folder (the
  encrypted wallet file, the encrypted state, the clear private address, the
  RPC setting and the public transaction cache), read the engine's memory
  while the wallet is unlocked, replace the app or its prover binaries
  (the bundle is unsigned), and talk to the pool prover on its loopback port,
  which proves whatever it is sent. It can also watch the user type the
  password. The app defends none of this: same-user malware wins.
- A program running as another user sees the app's loopback ports and can
  send requests to the pool prover; it cannot read the folder (mode 0700,
  files 0600) without that user's rights.
- The renderer is sandboxed with context isolation and no Node integration,
  loads only its own files under `app://b2/` with the policy
  `default-src 'self'`, cannot navigate or open windows, and reaches the
  engine only through 13 bridged calls; the engine accepts them only from its
  own window's top frame.

### The public account and the RPC

- The public account is a separate key from the same seed, at
  m/44'/501'/0'/1' (the main key, m/44'/501'/0'/0', stays out of every vault
  transaction). Its balances are read with `getBalance` and
  `getTokenAccountsByOwner`, which name its address, only while Home, Shield
  or Unshield is shown or Refresh is pressed, and never while a private send
  or unshield is built or submitted.
- An RPC provider that sees both these reads and the wallet's submissions can
  link the public account to this client, and through the client's network
  address to the private transfers it sends: the same address that asks for
  the public account's balance also submits the vault transactions, the
  sponsor pays for them, and their timing follows the user's actions. Separate
  endpoints or network anonymity for the two kinds of traffic are an open
  gate.
- The fee payer of every vault transaction (on localnet a test sponsor key
  read from a file named by `B2_SPONSOR_FILE`, on mainnet the fee relay)
  learns what the sponsor learns (see "The sponsor").

## Deposits, releases and snapshots

### Deposits and releases without the indexer

- `vaultDeposit` finds the depositing key's pool notes, and `vaultDeposit` and
  `vaultRelease` refresh the depositor's or the payout key's notes after the
  transaction lands, from the tree mirror's transactions: the SDK's wallet
  sync runs against a local reader of what the mirror already fetched with
  chain-wide RPC reads. No request names the key's tags or nullifiers, so the
  indexer operator no longer learns which pool notes a depositor holds or
  which one-time key received a release. The app makes no indexer request
  _(tested, with the indexer stopped)_.
- What the RPC provider learns is unchanged: the mirror's reads are the same
  chain-wide reads every sync makes.

### Snapshots

- A snapshot is cut at the newest finalized slot F: the tree account and the
  tree's listing are read at finalized commitment, only the listed
  transactions at or below F are written, and their replay must equal that
  account. On a validator that honours finalized commitment for those reads, a
  transaction a fork later drops can no longer be in a snapshot. The local
  test validator answers both reads with its latest state, so there the cut
  is at its tip; the gate stays open. An importer fetches newer transactions itself and checks the result
  against the tree account at the tip.
- Two exporters at the same tree position still write byte-identical files:
  the file records the slot of its newest transaction, not the moving
  finalized slot.

### The pool prover's restarts

- The pool prover is restarted when it exits, at most three times in 60
  seconds; after that it stays down until the user tries again. A prover that
  keeps crashing (a bad binary, a missing key file, something killing it)
  therefore costs at most three restarts a minute, and the user sees
  `PROVER_UNAVAILABLE` instead of a silent loop. A restart waits for the
  operation in flight to end, so a proof is never finished by a different
  process than the one that started it.
