# Privacy properties and threat models

This document describes what B2 hides, what leaks under two explicit observer models, the design properties that let public-to-public moves be linked, what mainnet measurements found, how volume affects public payouts, and a blind evaluation protocol anyone can run.

## 1. Observer models

1. **Model A — Public chain observer**: Reads every Solana transaction, account state, timestamp, and SPR tree-0 event. Has no access to B2's web host, fee relay, market makers, or RPC providers.
2. **Model B — Public chain plus B2 infrastructure**: Model A plus full access to B2's operated infrastructure: the fee relay (`apps/relay/`), the delta feed (`apps/feed/`), the default RPC endpoint shipped in the web build (`B2_WEB_RPC_URL`), and both market makers (`MM1` and `MM2`). **During the launch beta, B2 operates both `MM1` and `MM2`**, so Model B represents the trust boundary of the current deployment.

---

## 2. What is hidden and what leaks per flow

### 2.1 Payment inside B2 (vault-to-vault `TRANSFER`)

- **Hidden (Model A)**: Sender identity, recipient `b2:` address/claim, transfer amount, whether 1 or 2 input notes were spent (slot B is padded with an SPR dummy), and whether the transaction is an ordinary payment or a SKAS lock spend (`programs/vault/program/src/circuits/universal.rs`). The fee payer is the shared relay (`apps/relay/src/index.ts`), not the sender.
- **Leaks (Model A)**: Transaction slot and block time; existence of a vault transaction against `E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6` and tree 0; `slot_bound` (which is at or below `Clock.slot`). In addition, the sender knows the output's commitment and blinding and can compute its SPR nullifier to see when that output is subsequently spent (`docs/THREAT_MODEL.md`).
- **Leaks (Model B / network metadata)**:
  - **Fee relay (`apps/relay/`)**: Observes the client's IP address on `POST /v1/submit` and correlates it with the submitted wire transaction. The relay does not write logs (`apps/relay/src/index.ts`); its Durable Object `Ledger` stores only `ip:<salted-sha256>` submission timestamps for **1 hour** and 15-minute aggregate fee buckets for **24 hours** (`apps/relay/src/ledger.ts`).
  - **RPC provider**: Observes the client's IP address on RPC calls (`getSignaturesForAddress`, `getTransaction`, `getAccountInfo`). Using the delta feed (`apps/feed/`) reduces RPC calls to transactions after the newest chunk, but the RPC still sees when a wallet syncs. Users may substitute a custom RPC in Settings (`apps/web/src/config.ts`).

### 2.2 Add funds or pay a B2 address (direct shield or SKAS entry)

- **Direct shield (`shield` circuit)**:
  - **Hidden (Model A)**: Recipient `b2:` address/claim (encrypted under a fresh viewing key) and which subsequent private spends belong to that shielded balance.
  - **Leaks (Model A)**: Funding public Solana account, exact SOL amount (capped at 1 SOL on mainnet beta, `programs/vault/program/src/state.rs`), and timestamp.
- **SKAS entry (`MM1` swap into a B2 note)**:
  - **Hidden (Model A)**: Recipient `b2:` address/claim and which on-chain `vault_universal` transaction claimed the lock note (the lock spend is byte-shape identical to any other `TRANSFER`).
  - **Leaks (Model A)**: Public funding address, exact public SOL amount $a$ sent to $J$, timestamp of deposit to $J$, and the later sweep of $J$ to `MM1`'s `MM_SWEEP_TO` wallet (after a random 30–600 s delay; `apps/mm/src/main.ts`).
  - **Leaks (Model B)**: `MM1` observes the client's IP (salted SHA-256 hash in memory for 1-minute rate limiting), deposit amount $a$, $J$, the funding source of $J$, the entry lock opening, and session timestamps. Sealed session records are kept in SQLite (`apps/mm/src/store.ts`) for `MM_RETENTION_DAYS` (**7 days** by default) after completion, then pruned.

### 2.3 Send to a public Solana address (SKAS entry + exit)

- **Hidden (Model A, inside the pool)**: The intermediate private lock notes and their spends inside `vault_universal` carry no visible link to $J$ or $J'$.
- **Leaks (Model A, outside the pool)**:
  - Entry side: public funding address, exact amount $a$, $J$, timestamp, and sweep to `MM1`'s collection address.
  - Exit side: `MM2`'s hot wallet funding $J'$, $J'$ sweeping $p_{\mathrm{out}}$ to the destination public Solana address, payout timestamps, and part count (1–2 parts in `fast`, 2–4 in `standard`, 3–4 in `maximum`; `packages/settlement-client/src/plan.ts`).
  - **Amount and timing correlation**: On a quiet pool, matching $a$ against $\sum p_{\mathrm{out}, i}$ (minus deterministic spread and 25 bps protocol fee) and matching timestamps links the entry to the exit (see Sections 3 to 5).
- **Leaks (Model B — launch operator runs both `MM1` and `MM2`)**:
  - `MM1` sees the entry session ($a$, $J$, funder, IP hash, time).
  - `MM2` sees each exit part session ($v_i$, $J'_i$, destination via `POST /broadcast`, IP hash, time).
  - Because one operator runs both `MM1` and `MM2` in launch beta, that operator can correlate entry sessions with exit sessions by amount, timing, and IP hash.
  - `MM1` and `MM2` retain encrypted `sealed_sessions` in SQLite for **7 days** (`MM_RETENTION_DAYS`), while `fee_ledger` (encrypted protocol-fee note openings) is retained **permanently** (`apps/mm/src/store.ts`).

---

## 3. Public-to-public moves: design notes

Inside the pool, an in-pool payment shows no sender, recipient or amount on chain; close timing on a low-traffic pool remains an observable hint. When both the source and the destination are public Solana accounts, the following properties of the current design let a chain analyst link the two ends of a SKAS move (entry through `MM1`, exit through `MM2`). Public test wallets should be funded independently: a shared funding source links them directly.

1. **Fixed collection wallet**: `MM1` sweeps every entry deposit $J$ to a single configured `MM_SWEEP_TO` wallet (`apps/mm/src/main.ts`), tagging every entry transaction on-chain as a B2 SKAS deposit.
2. **Fixed payout hot wallets and public rebalancing**: `MM2` funds every exit $J'$ from a small, fixed set of hot wallets (`MM_HOT_WALLETS_FILE`), and `MM1` publicly transfers swept SOL to `MM2`'s hot wallets during rebalancing (`apps/mm/src/ops.ts`). This publicly ties the entry pool of addresses to the exit pool of addresses.
3. **Exact sum conservation**: Entry spread (`7.5` bps, min `150,000` lamports), exit spread (`7.5` bps, min `150,000` lamports), exit protocol fee (`25` bps), and `SWEEP_FEE` (`5,000` lamports/part) are deterministic (`packages/settlement-client/src/protocol.ts`). Given a candidate entry amount $a$ and candidate exit payouts $\{p_i\}$, an analyst can test exact arithmetic conservation within a few lamports.
4. **Multi-part payouts to one destination**: Splitting an exit into 2–4 parts (`packages/settlement-client/src/plan.ts`) that all sweep into the **same** destination address clusters those parts trivially on-chain—revealing their exact sum $\sum p_i$ directly and making sum-conservation matching easier, not harder.

---

## 4. Mainnet measurements

- **Payments inside B2**: An independent analysis of in-pool payments on mainnet, given only public chain data, could not identify the sender, the recipient or the amount of any payment.
- **Payments to a public wallet, made in one sitting on a quiet day**: The amount and the timing of the entry deposit and the exit payouts can be matched, which links the funding wallet to the destination wallet. What reduces this:
  - **Waiting** between adding funds and sending, so other moves open and close in between.
  - **Different amounts**, so no single entry deposit equals the sum of one destination's payouts.
  - **Partial payouts**, sending part of a balance at a time instead of the full amount added.
  - **Standard or Maximum delivery**, which spread the exit parts over 20–90 minutes or 1–3 days (`packages/settlement-client/src/plan.ts`).
  - **Paying a `b2:` address**, which keeps the payment inside the pool, where sender, recipient and amount stay hidden (Section 2.1).

---

## 5. How volume affects public payouts

When both the source and the destination are public Solana accounts, cryptography inside the pool cannot hide information that appears on the public Solana ledger outside the pool. On a low-volume day (few concurrent users entering and exiting with overlapping amounts):

- Entry timestamp $t_{\mathrm{in}}$ and exit timestamps $\{t_{\mathrm{out}, i}\}$ narrow the candidate set to the small number of moves open in that interval.
- Exact amount conservation uniquely identifies a move whenever no other concurrent move has an overlapping amount or subset sum.
- Even under `standard` (20–90 min) or `maximum` (1–3 day) exit spans, if only a handful of moves occur in that window and all parts converge on one public destination address, a chain analyst can still match the sum of incoming hot-wallet sweeps against the preceding entry deposit.
- **Practical conclusion**: Strong public-chain hiding currently applies to **funds that stay inside B2** (in-pool balances and vault-to-vault payments). Public-to-public SKAS moves on a low-volume deployment should be treated as vulnerable to timing and amount-conservation analysis until concurrent volume, multi-operator liquidity, and public-leg decorrelation mature.

---

## 6. Blind test protocol

Anyone can audit B2's privacy empirically against a Model A analyst using the three blind experiments below. All test wallets must be funded independently (no shared test funder), and the analyst receives only public chain data and the experiment's public inputs.

### Test 1: Forward discovery (given a sender, find the recipient)
- **Setup**: Run $N$ independent moves over a window containing background pool traffic of $K$ concurrent candidate exits (same asset). Give the analyst the $N$ sender transactions (or entry $J$ addresses) and ask for a single predicted recipient address per sender.
- **Random-guess baseline**: $p_0 = 1 / K$ per trial (expected hits $N / K$).
- **Rejection threshold**: Reject the null hypothesis ("no better than random guessing") if the analyst achieves hits $H$ with one-sided exact binomial $p$-value $\Pr[\mathrm{Binomial}(N, p_0) \ge H] < 0.01$ (or top-1 accuracy exceeding $p_0 + 2.58\sqrt{p_0(1-p_0)/N}$ for large $N$).

### Test 2: Pair confirmation (true pairs vs. matched controls)
- **Setup**: Construct $2N$ candidate `(sender, recipient)` pairs: $N$ true pairs and $N$ decoy control pairs matched on coarse time window and amount bucket (within $\pm 10\%$). Shuffle and present all $2N$ pairs to the analyst for binary classification (`linked` / `not linked`) or calibrated scores.
- **Random-guess baseline**: Accuracy $0.50$, ROC AUC $0.50$.
- **Rejection threshold**: Reject hiding if accuracy exceeds $0.50 + 2.58 \cdot (0.50 / \sqrt{2N})$ (one-sided $\alpha = 0.01$ binomial test on $2N$ pairs) or if the 99% bootstrap confidence interval for AUC lies strictly above $0.50$.

### Test 3: Cover-interval distinguishability
- **Setup**: During an active cover window, record $M$ transactions of class A (e.g., ordinary `TRANSFER` inside B2) and $M$ transactions of class B (e.g., SKAS `CLAIM` or `REFUND`), shuffled without labels. Ask the analyst to label each transaction's class using only on-chain data.
- **Random-guess baseline**: Accuracy $0.50$.
- **Rejection threshold**: Reject indistinguishability if the analyst achieves one-sided exact binomial $p$-value $< 0.01$ against $p_0 = 0.50$ over the $2M$ trials.

### Sample-size warning
**A small number of trials cannot support a strong privacy claim.** For example, with $N = 10$ pair-confirmation trials ($2N = 20$), an analyst could have a true linking advantage of 65% and still stay below the $\alpha = 0.01$ threshold more than half the time. A small test that shows no linkage only rules out trivial, deterministic linkage; statistical confidence against partial timing or traffic-analysis leakage requires $N \ge 100$ independent trials under realistic concurrent volume.
