// A whole "Send privately" move: entry through one market maker (public SOL
// at J into a private note), then exit through another, part by part (each
// part a lock note claimed for public SOL at J', swept to the destination).
// Every key, share, code and session id derives from the move's seed, and
// every step reads its state from the chain and the market makers' /status,
// so `resumeMove` continues from any point with empty storage.

import { createNoopSigner, type Address, type TransactionSigner } from "@solana/kit";
import { decodeVaultPayee, findVaultUtxosInTransaction, vaultClaim, type B2Connection, type FoundVaultUtxo, type TransactionSubmitter, type VaultConfig, type VaultRequest } from "b2-core";
import * as sc from "b2-settlement-crypto";
import { Chain, derive, fieldOf, SLOT_MS, viewer } from "./chain.ts";
import { decodeCode, encodeCode, expandSeed, type MoveParams } from "./code.ts";
import { planParts, type Level, type Part } from "./plan.ts";
import { entryAmounts, exitAmounts, EXIT_FEE_BPS, fromHex, hex, sameTerms, spreadOf, SWEEP_FEE, termsFromJson, termsToJson, vaultLockTerms, type Opening, type Quote, type Spread, type Status, type Terms } from "./protocol.ts";

/** The fee relay: names its fee payer and submits a transaction that fee payer signs. */
export interface FeeRelay extends TransactionSubmitter {
  info(): Promise<{ readonly feePayer: Address }>;
}

export interface Clock {
  now(): number;
  /** Resolves at `time` (ms). */
  sleepUntil(time: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleepUntil: (time) => new Promise((resolve) => setTimeout(resolve, Math.max(0, time - Date.now()))),
};

export type MoveEvent =
  | { readonly type: "preparing" }
  | { readonly type: "prepared" }
  | { readonly type: "deposit-seen"; readonly amount: bigint }
  | { readonly type: "private"; readonly value: bigint; readonly signature?: string }
  | { readonly type: "part-delivered"; readonly part: number; readonly parts: number; readonly amount: bigint; readonly at: number; readonly fundedBy?: Address }
  | { readonly type: "eta"; readonly remainingMs: number }
  | { readonly type: "entry-refunded"; readonly amount: bigint; readonly reason: "wrong-amount" | "expired" }
  | { readonly type: "part-retrying"; readonly part: number; readonly attempt: number }
  | { readonly type: "part-refunded"; readonly part: number }
  | { readonly type: "done" };

export interface MoveDeps {
  /** The entry side's RPC: the only one asked about J and its funding address. */
  readonly entryConn: B2Connection;
  /** The exit side's RPC: the only one asked about the J' addresses and the destination. */
  readonly exitConn: B2Connection;
  readonly config: VaultConfig;
  /** Pays every vault transaction of the move (the claims, exit locks and refunds); never a wallet that funds or sweeps J. */
  readonly relay?: FeeRelay;
  /** Tests: a dedicated fee-payer key in place of the relay. */
  readonly feePayer?: TransactionSigner;
  readonly fetch?: typeof fetch;
  readonly clock?: Clock;
  readonly pollMs?: number;
  readonly onEvent?: (event: MoveEvent) => void;
  /** Errors a step swallows and retries (a lost race, a market maker that said no). */
  readonly onError?: (error: unknown) => void;
  /** Entry refund: confirms (or changes) the destination before sweeping J back. Without it, J sweeps straight to its funding source. */
  readonly confirmRefund?: (info: { readonly defaultAddress?: Address; readonly amount: bigint; readonly reason: "wrong-amount" | "expired" }) => Promise<Address>;
  /** How many times an exit part retries after a refund in one run (default 3). */
  readonly maxExitAttempts?: number;
  /** Tests: never send an exit part's code. */
  readonly withholdExitCode?: boolean;
  /** Tests: send the exit market maker a wrong opening. */
  readonly corruptExitOpening?: "value" | "fee";
  /**
   * The pool state the tree reads need (lock notes, own notes, spends,
   * proofs), loading in the background: every tree read waits for `ready`,
   * with a "preparing" event while it does. Without it, the first tree read
   * syncs the tree itself. Starting a move never needs it.
   */
  readonly pool?: { readonly loaded: () => boolean; readonly ready: () => Promise<void> };
  /** The commitment the entry lock's transaction is read at before the deposit address is given; finalized by default. */
  readonly lockCommitment?: "confirmed" | "finalized";
}

/**
 * A deposit's entry claim pays a wallet, not a note of the move's own: the
 * wallet's request, and how to tell that the transaction that spent the lock
 * paid it (the wallet's own sync), rather than refunded it.
 */
export interface EntryOwner {
  readonly request: VaultRequest;
  /** Optional: when the caller holds the recipient wallet, confirms its sync saw `signature`. */
  credited?(signature: string): Promise<boolean>;
}

export interface StartMoveInput {
  readonly amount: bigint;
  readonly destination?: Address;
  /** Entry-only payment directly to a recipient's B2 address (`b2:`). */
  readonly b2Destination?: string;
  readonly level?: Level;
  readonly entryMm: string;
  readonly exitMm: string;
  /** Tests: a chosen seed. */
  readonly seed?: Uint8Array;
  /** 16 random bytes the seed expands from: the move gets a short b2move2 code. */
  readonly shortSeed?: Uint8Array;
}

export interface StartedMove {
  readonly code: string;
  readonly depositAddress: Address;
  /** The exact amount to send to the deposit address. */
  readonly amount: bigint;
  /** The deposit must arrive before this slot, and before about `deadline` (ms). */
  readonly deadlineSlot: bigint;
  readonly deadline: number;
  readonly move: Move;
}

export class MarketMakerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`market maker: ${status} ${code}`);
  }
}

const ENTRY_NOTE = 0;
/** The longest wait from an entry lock's refund time to its late claim the client accepts (slots, about 36 h). */
const MAX_LATE_CLAIM_WAIT = 324_000n;

/** The exit lock's late claim: none (sessions before it existed), or after T1 within MAX_LATE_CLAIM_WAIT of it. */
function exitLateClaimOk(refundSlot: bigint, lateClaimSlot: bigint): boolean {
  return lateClaimSlot === 0n || (lateClaimSlot > refundSlot && lateClaimSlot - refundSlot <= MAX_LATE_CLAIM_WAIT);
}

interface EntrySetup {
  readonly quote: Quote;
  readonly address: Address;
  readonly terms: sc.LockTerms;
  readonly claim: Uint8Array;
  readonly maker: { readonly bj: sc.BjPoint };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class Move {
  readonly params: MoveParams;
  readonly code: string;
  /** The b2move1 form, which resumeMove and decodeCode read without asking the entry market maker. */
  readonly longCode: string;
  readonly #deps: MoveDeps;
  /** Reads and writes about J and its funder; also the entry claim. */
  readonly #entryChain: Chain;
  /** Reads and writes about each J' and the destination; also the exit locks and refunds. */
  readonly #exitChain: Chain;
  readonly #clock: Clock;
  readonly #fetch: typeof fetch;
  #fee: Promise<{ feePayer: TransactionSigner; relay?: TransactionSubmitter }> | undefined;
  readonly #spreads = new Map<string, Promise<Spread>>();
  #waiting = false;
  readonly #owner: EntryOwner | undefined;
  #claimSignature: string | undefined;

  constructor(params: MoveParams, deps: MoveDeps, owner?: EntryOwner) {
    if (!deps.relay && !deps.feePayer) throw new Error("a move needs the fee relay");
    this.params = params;
    this.code = encodeCode(params);
    const { seed, amount, destination, b2Destination, level, entryMm, exitMm, startedAt } = params;
    this.longCode = encodeCode({ seed, amount, destination, ...(b2Destination ? { b2Destination } : {}), level, entryMm, exitMm, startedAt });
    this.#deps = deps;
    this.#entryChain = new Chain(deps.entryConn, deps.config);
    this.#exitChain = new Chain(deps.exitConn, deps.config);
    this.#clock = deps.clock ?? realClock;
    this.#fetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.#owner = owner ?? (b2Destination ? { request: decodeVaultPayee(b2Destination) } : undefined);
  }

  /** The transaction signature that claimed this move's entry lock, once known. */
  get claimSignature(): string | undefined {
    return this.#claimSignature;
  }

  /** The payer of the move's vault transactions: the relay's fee payer, submitted through the relay; or the test key. */
  #payer(): Promise<{ feePayer: TransactionSigner; relay?: TransactionSubmitter }> {
    const { relay, feePayer } = this.#deps;
    this.#fee ??= feePayer ? Promise.resolve({ feePayer }) : relay!.info().then((info) => ({ feePayer: createNoopSigner(info.feePayer), relay: relay! }));
    this.#fee.catch(() => (this.#fee = undefined));
    return this.#fee;
  }

  /** A market maker's spread, from its /config. */
  #spread(base: string): Promise<Spread> {
    let spread = this.#spreads.get(base);
    if (!spread) {
      spread = this.#call<Terms>(base, "/config").then(spreadOf);
      spread.catch(() => this.#spreads.delete(base));
      this.#spreads.set(base, spread);
    }
    return spread;
  }

  // ---- derivations from the seed ----------------------------------------------------------

  #derive(tag: string, index = 0) {
    return derive(this.params.seed, tag, index);
  }
  sessionId(side: "entry" | "exit", part = 0): string {
    return hex(this.#derive(`session-${side}`, part));
  }
  #noteView(index: number) {
    return this.#derive("note-view", index);
  }
  #noteSecret(index: number) {
    return fieldOf(this.#derive("note-secret", index));
  }
  async #noteRequest(index: number): Promise<VaultRequest> {
    return { version: 2, claim: await vaultClaim(this.#deps.config, this.#noteSecret(index)), viewingPublicKey: viewer(this.#noteView(index)).viewingPublicKey() };
  }
  #share(side: "entry" | "exit", part = 0) {
    return sc.deriveShare(this.params.seed, side === "entry" ? 0 : 100 + part);
  }
  #rho(side: "entry" | "exit", part = 0) {
    return sc.deriveShare(this.params.seed, side === "entry" ? 1 : 200 + part);
  }
  #lockView(side: "entry" | "exit", part = 0) {
    return this.#derive(`lock-view-${side}`, part);
  }
  #exitCode(part: number) {
    return sc.fromBytes32(fieldOf(this.#derive("code", part)));
  }
  /** Exit attempt `attempt` of part `part`: 0 uses `part` (0..3), retries use `1000 * attempt + part`. */
  #exitSlot(part: number, attempt: number): number {
    return attempt === 0 ? part : 1000 * attempt + part;
  }
  /** Notes: 0 the entry claim, i + 1 the change of exit part i, 500 + slot its refund, 900 a zero change. */
  #refundNote(part: number, attempt = 0): number {
    return 500 + this.#exitSlot(part, attempt);
  }

  #emit(event: MoveEvent) {
    this.#deps.onEvent?.(event);
  }

  /** One API call; a market maker that is down, restarting or answers 5xx or 429 is retried for about two minutes. */
  async #call<T>(base: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = body === undefined ? { method: "GET" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.#fetch(`${base}${path}`, init);
      } catch (error) {
        if (attempt >= 240) throw error;
        await pause(500);
        continue;
      }
      if ((response.status >= 500 || response.status === 429) && attempt < 240) {
        await pause(500);
        continue;
      }
      const json = (await response.json()) as T & { error?: string };
      if (!response.ok) throw new MarketMakerError(response.status, json.error ?? "error");
      return json;
    }
  }

  // ---- entry ----------------------------------------------------------------------------

  /** Quote, session and lock with the entry market maker, each checked. Idempotent. */
  async #entrySetup(): Promise<EntrySetup> {
    const base = this.params.entryMm;
    const sessionId = this.sessionId("entry");
    const quote = await this.#call<Quote>(base, "/quote", { sessionId, side: "entry", amount: this.params.amount.toString() });
    const { spread, value } = entryAmounts(this.params.amount, await this.#spread(base));
    if (quote.side !== "entry" || BigInt(quote.amount) !== this.params.amount || BigInt(quote.spread) !== spread || BigInt(quote.value) !== value) throw new Error("the entry quote's amounts are wrong");
    // T2 after T1, and at most about a day and a half after it: a user's late claim is never further away than that.
    if (BigInt(quote.lateClaimSlot) <= BigInt(quote.refundSlot) || BigInt(quote.lateClaimSlot) - BigInt(quote.refundSlot) > MAX_LATE_CLAIM_WAIT || !quote.codeHash) throw new Error("the entry quote's deadlines are wrong");
    const maker = sc.acceptShare(fromHex(quote.makerShareEd), fromHex(quote.makerShareBj), fromHex(quote.proof), fromHex(sessionId));
    const makerKey = sc.validateBjPoint(fromHex(quote.makerKey));
    const u = this.#share("entry");
    const user = sc.sharePublic(u);
    const session = await this.#call<{ address: Address }>(base, "/session", {
      sessionId,
      userShareEd: hex(user.ed),
      userShareBj: hex(sc.packPoint(user.bj)),
      userKey: hex(sc.packPoint(sc.revealKey(this.#rho("entry")))),
      proof: hex(sc.proveDleq(u, fromHex(sessionId))),
      lockViewingSecret: hex(this.#lockView("entry")),
    });
    const address = sc.splitKeyAddress(user.ed, maker.ed.toBytes()).address;
    if (session.address !== address) throw new Error("the entry market maker's J is not U + M");
    const { opening } = await this.#call<{ opening: Opening }>(base, "/lock", { sessionId });
    const offered = termsFromJson(opening.terms);
    const expected: sc.LockTerms = {
      claimantShare: user.bj,
      claimantKey: makerKey,
      refunderShare: sc.validateBjPoint(fromHex(quote.makerShareBj)),
      refunderKey: sc.revealKey(this.#rho("entry")),
      codeHash: sc.fromBytes32(fromHex(quote.codeHash)),
      refundSlot: BigInt(quote.refundSlot),
      lateClaimSlot: BigInt(quote.lateClaimSlot),
      refundOwner: offered.refundOwner,
      feeBps: 0,
    };
    if (!sameTerms(offered, expected)) throw new Error("the entry lock's terms are not the quoted ones");
    if (BigInt(opening.value) !== value) throw new Error("the entry lock's value is not the quoted one");
    const claim = sc.lockOwner(expected);
    await this.#lockInTransaction(opening.signature, claim, value);
    return { quote, address, terms: expected, claim, maker: { bj: expected.refunderShare } };
  }

  /**
   * The entry lock, from the one transaction the market maker names, read
   * from the entry RPC at `lockCommitment`: it succeeded, it is the vault
   * program's, and it holds a note whose fields recompute to its commitment,
   * locked to these terms (`claim`: the session's keys, the code hash, the
   * deadlines) with the quoted value. No tree read.
   */
  async #lockInTransaction(signature: string, claim: Uint8Array, value: bigint): Promise<void> {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) throw new Error("the entry market maker named no lock transaction");
    const candidates = [{ index: 1, keypair: viewer(this.#lockView("entry")) as never, claim }];
    for (let attempt = 0; ; attempt++) {
      const found = await findVaultUtxosInTransaction({ conn: this.#deps.entryConn, config: this.#deps.config, signature: signature as never, candidates, commitment: this.#deps.lockCommitment ?? "finalized" });
      if (found) {
        if (!found.ok) throw new Error("the entry lock's transaction failed");
        if (!found.vault) throw new Error("the entry lock's transaction is not the vault program's");
        if (!found.utxos.some((note) => note.amount === value)) throw new Error("the entry lock's transaction holds no note with the quoted terms and value");
        return;
      }
      if (attempt >= 120) throw new Error("the entry lock's transaction is not on chain");
      await pause(500);
    }
  }

  /** "preparing" while a tree read waits for the pool state, "prepared" once after it. */
  #preparing(waiting: boolean): void {
    if (waiting === this.#waiting) return;
    this.#waiting = waiting;
    this.#emit({ type: waiting ? "preparing" : "prepared" });
  }

  /** Before a tree read: waits for the pool state, saying so while it does. */
  async #tree(): Promise<void> {
    const pool = this.#deps.pool;
    while (pool && !pool.loaded()) {
      this.#preparing(true);
      await pool.ready().catch(() => pause(this.#deps.pollMs ?? 1_000));
    }
    this.#preparing(false);
  }

  /** Sets up the entry and returns the deposit address. */
  async start(): Promise<Omit<StartedMove, "move" | "code">> {
    await sc.ready();
    const entry = await this.#entrySetup();
    const slots = BigInt(entry.quote.refundSlot) - (await this.#entryChain.slot());
    return { depositAddress: entry.address, amount: this.params.amount, deadlineSlot: BigInt(entry.quote.refundSlot), deadline: this.#clock.now() + Number(slots) * SLOT_MS };
  }

  async #claimEntry(entry: EntrySetup, note: FoundVaultUtxo, code: bigint | undefined): Promise<void> {
    const payer = await this.#payer();
    await this.#entryChain.spendLock(payer.feePayer, {
      sender: viewer(this.#noteView(ENTRY_NOTE)),
      note,
      lock: { path: code === undefined ? "lateClaim" : "claim", terms: vaultLockTerms(entry.terms), share: sc.toBytes32(this.#share("entry")), ...(code === undefined ? {} : { code: sc.toBytes32(code) }) },
      request: this.#owner?.request ?? (await this.#noteRequest(ENTRY_NOTE)),
      paymentAmount: note.amount,
      change: { claim: (await this.#noteRequest(900)).claim, amount: 0n },
    }, payer.relay);
  }

  /** A deposit: runs the entry only. "credited" once the claim paid the wallet, "refunded" when the market maker refunded (J swept back). */
  async runEntry(): Promise<"credited" | "refunded"> {
    await sc.ready();
    const result = await this.#entry();
    this.#emit({ type: "done" });
    return result ? "credited" : "refunded";
  }

  /** Until the entry lock is spent: the private note (a deposit: the lock note itself, once the wallet holds its claim), or undefined when the market maker refunded. */
  async #entry(): Promise<FoundVaultUtxo | undefined> {
    const entry = await this.#entrySetup();
    const amount = this.params.amount;
    let seen = false;
    let maxHeld = 0n;
    for (;;) {
      const pool = this.#deps.pool;
      if (pool && !pool.loaded()) {
        // The deposit shows without the tree; the claim and a refund wait for it.
        const held = await this.#entryChain.balance(entry.address, "finalized");
        if (held > maxHeld) maxHeld = held;
        if (held >= amount && !seen) {
          seen = true;
          this.#emit({ type: "deposit-seen", amount });
        }
        this.#preparing(true);
        await Promise.race([pool.ready().catch(() => undefined), pause(this.#deps.pollMs ?? 1_000)]);
        continue;
      }
      this.#preparing(false);
      const note = await this.#entryChain.lockNote(this.#lockView("entry"), entry.claim);
      if (!note) throw new Error("the entry lock left the tree");
      if (note.spent) {
        const spender = await this.#entryChain.spender(note.nullifier);
        // Check whether the spending transaction is MM1's refund (its reveal opens to m with m*Base8 = maker.bj).
        let refundedShare: bigint | undefined;
        if (spender) {
          try {
            refundedShare = sc.decryptReveal(await this.#entryChain.reveal(spender), this.#rho("entry"), entry.maker.bj);
          } catch {
            refundedShare = undefined;
          }
        }
        if (refundedShare === undefined) {
          if (this.#owner) {
            if (this.#owner.credited) {
              if (spender && (await this.#owner.credited(spender))) {
                this.#claimSignature = spender;
                this.#emit({ type: "private", value: note.amount, signature: spender });
                return note;
              }
              await pause(this.#deps.pollMs ?? 1_000);
              continue;
            }
            if (spender) this.#claimSignature = spender;
            this.#emit({ type: "private", value: note.amount, ...(spender ? { signature: spender } : {}) });
            return note;
          }
          const request = await this.#noteRequest(ENTRY_NOTE);
          const own = await this.#entryChain.ownNote(this.#noteView(ENTRY_NOTE), request.claim);
          if (own) {
            if (spender) this.#claimSignature = spender;
            this.#emit({ type: "private", value: own.amount, ...(spender ? { signature: spender } : {}) });
            return own;
          }
          await pause(this.#deps.pollMs ?? 1_000);
          continue;
        }
        // The market maker refunded: its reveal gives m, and J goes back to the user's refund address (funding source by default).
        const m = refundedShare;
        const held = await this.#entryChain.balance(entry.address);
        const reason = seen ? "expired" : maxHeld > 0n && maxHeld !== amount ? "wrong-amount" : held > 0n && held !== amount ? "wrong-amount" : "expired";
        const source = held > SWEEP_FEE ? await this.#entryChain.fundingSource(entry.address) : undefined;
        const target = held > SWEEP_FEE && this.#deps.confirmRefund ? await this.#deps.confirmRefund({ ...(source ? { defaultAddress: source } : {}), amount: held - SWEEP_FEE, reason }) : source;
        const swept = target ? await this.#entryChain.sweep(sc.combineScalars(this.#share("entry"), m), entry.address, target) : undefined;
        this.#emit({ type: "entry-refunded", amount: swept?.amount ?? 0n, reason });
        return undefined;
      }
      const slot = await this.#entryChain.slot();
      const held = await this.#entryChain.balance(entry.address, "finalized");
      if (held > maxHeld) maxHeld = held;
      const funded = held >= amount;
      if (funded && !seen) {
        seen = true;
        this.#emit({ type: "deposit-seen", amount });
      }
      if (funded) {
        let code: bigint | undefined;
        try {
          code = sc.fromBytes32(fromHex((await this.#call<{ code: string }>(this.params.entryMm, "/authorize", { sessionId: this.sessionId("entry") })).code));
        } catch (error) {
          this.#deps.onError?.(error);
          code = undefined;
        }
        try {
          if (code !== undefined) await this.#claimEntry(entry, note, code);
          else if (slot >= BigInt(entry.quote.lateClaimSlot)) await this.#claimEntry(entry, note, undefined);
        } catch (error) {
          // A spend that lost a race with the market maker's: the next round reads the chain.
          this.#deps.onError?.(error);
        }
      }
      await pause(this.#deps.pollMs ?? 1_000);
    }
  }

  // ---- exit ----------------------------------------------------------------------------

  async #exitPart(index: number, parts: readonly Part[]): Promise<void> {
    await this.#tree();
    const base = this.params.exitMm;
    const value = parts[index]!.value;
    const maxAttempts = this.#deps.maxExitAttempts ?? 3;
    let failures = 0;

    for (let attempt = 0; ; attempt++) {
      const slot = this.#exitSlot(index, attempt);
      const refundIndex = this.#refundNote(index, attempt);
      const refund = await this.#noteRequest(refundIndex);
      // A prior run (or attempt) already refunded this attempt into `refundIndex`: advance straight to the next attempt.
      if (await this.#exitChain.ownNote(this.#noteView(refundIndex), refund.claim)) continue;

      const inputIndex = attempt === 0 ? index : this.#refundNote(index, attempt - 1);
      const changeIndex = attempt === 0 ? index + 1 : 900;
      const sessionId = this.sessionId("exit", slot);
      const quote = await this.#call<Quote>(base, "/quote", { sessionId, side: "exit", amount: value.toString() });
      const { fee, spread, payout } = exitAmounts(value, await this.#spread(base));
      if (quote.side !== "exit" || BigInt(quote.value) !== value || BigInt(quote.fee ?? -1) !== fee || BigInt(quote.spread) !== spread || BigInt(quote.payout ?? -1) !== payout || !exitLateClaimOk(BigInt(quote.refundSlot), BigInt(quote.lateClaimSlot))) {
        throw new Error("the exit quote's amounts are wrong");
      }
      const maker = sc.acceptShare(fromHex(quote.makerShareEd), fromHex(quote.makerShareBj), fromHex(quote.proof), fromHex(sessionId));
      const u = this.#share("exit", slot);
      const user = sc.sharePublic(u);
      const session = await this.#call<{ address: Address }>(base, "/session", {
        sessionId,
        userShareEd: hex(user.ed),
        userShareBj: hex(sc.packPoint(user.bj)),
        userKey: hex(sc.packPoint(sc.revealKey(this.#rho("exit", slot)))),
        proof: hex(sc.proveDleq(u, fromHex(sessionId))),
        lockViewingSecret: hex(this.#lockView("exit", slot)),
      });
      const address = sc.splitKeyAddress(user.ed, maker.ed.toBytes()).address;
      if (session.address !== address) throw new Error("the exit market maker's J' is not U' + M'");
      const terms: sc.LockTerms = {
        claimantShare: sc.validateBjPoint(fromHex(quote.makerShareBj)),
        claimantKey: sc.revealKey(this.#rho("exit", slot)),
        refunderShare: user.bj,
        refunderKey: sc.validateBjPoint(fromHex(quote.makerKey)),
        codeHash: sc.poseidon(this.#exitCode(slot)),
        refundSlot: BigInt(quote.refundSlot),
        lateClaimSlot: BigInt(quote.lateClaimSlot),
        refundOwner: sc.fromBytes32(refund.claim),
        feeBps: EXIT_FEE_BPS,
      };
      const claim = sc.lockOwner(terms);
      let lock = await this.#exitChain.lockNote(this.#lockView("exit", slot), claim);
      let signature = "";
      if (!lock) {
        const input = await this.#exitChain.ownNote(this.#noteView(inputIndex), (await this.#noteRequest(inputIndex)).claim);
        if (!input || input.spent) throw new Error(`exit part ${index}: its input note is missing`);
        const payer = await this.#payer();
        const prepared = await this.#exitChain.pay(payer.feePayer, {
          note: input,
          secret: this.#noteSecret(inputIndex),
          sender: viewer(this.#noteView(changeIndex)),
          request: { version: 2, claim, viewingPublicKey: viewer(this.#lockView("exit", slot)).viewingPublicKey() },
          amount: value,
          changeClaim: (await this.#noteRequest(changeIndex)).claim,
        }, payer.relay);
        signature = prepared.built.signature ?? "";
        lock = await this.#exitChain.lockNote(this.#lockView("exit", slot), claim);
      }
      const sent = this.#deps.corruptExitOpening === "fee" ? { ...termsToJson(terms), feeBps: 0 } : termsToJson(terms);
      const openingValue = this.#deps.corruptExitOpening === "value" ? value - 1n : value;
      await this.#call(base, "/lock", { sessionId, opening: { terms: sent, value: openingValue.toString(), signature } });
      let authorized = false;
      for (;;) {
        const note = await this.#exitChain.lockNote(this.#lockView("exit", slot), claim);
        if (!note) throw new Error(`exit part ${index}: the lock left the tree`);
        if (note.spent) {
          if (await this.#exitChain.ownNote(this.#noteView(refundIndex), refund.claim)) {
            failures += 1;
            if (failures >= maxAttempts) {
              this.#emit({ type: "part-refunded", part: index });
              return;
            }
            this.#emit({ type: "part-retrying", part: index, attempt: failures });
            break;
          }
          const spender = await this.#exitChain.spender(note.nullifier);
          const m = sc.decryptReveal(await this.#exitChain.reveal(spender!), this.#rho("exit", slot), terms.claimantShare);
          const status = await this.#call<Status>(base, `/status?session=${sessionId}`).catch(() => undefined);
          // Hand the user-signed J' -> destination sweep to MM2 to broadcast so the exit RPC sees no sendTransaction from the client.
          const swept = await this.#exitChain.sweep(sc.combineScalars(u, m), address, this.params.destination, async (transaction) => {
            await this.#call<{ signature: string }>(base, "/broadcast", { sessionId, transaction });
          });
          this.#emit({ type: "part-delivered", part: index, parts: parts.length, amount: swept?.amount ?? 0n, at: this.#clock.now(), ...(status?.funded ? { fundedBy: await this.#exitChain.fundingSource(address) } : {}) } as MoveEvent);
          return;
        }
        if ((await this.#exitChain.slot()) >= terms.refundSlot) {
          try {
            const payer = await this.#payer();
            await this.#exitChain.spendLock(payer.feePayer, {
              sender: viewer(this.#noteView(refundIndex)),
              note,
              lock: { path: "refund", terms: vaultLockTerms(terms), share: sc.toBytes32(u) },
              request: refund,
              paymentAmount: note.amount,
              change: { claim: (await this.#noteRequest(900)).claim, amount: 0n },
            }, payer.relay);
          } catch (error) {
            // The market maker's claim landed first: the next round reads it.
            this.#deps.onError?.(error);
          }
        } else if (!authorized && !this.#deps.withholdExitCode && (await this.#exitChain.balance(address)) >= payout + SWEEP_FEE) {
          try {
            await this.#call(base, "/authorize", { sessionId, code: hex(sc.toBytes32(this.#exitCode(slot))) });
            authorized = true;
          } catch (error) {
            // Retried next round.
            this.#deps.onError?.(error);
          }
        }
        await pause(this.#deps.pollMs ?? 1_000);
      }
    }
  }

  /** Runs the move to its end from whatever state the chain and the market makers hold. */
  async run(): Promise<void> {
    await sc.ready();
    const note = await this.#entry();
    if (!note || this.params.b2Destination) {
      this.#emit({ type: "done" });
      return;
    }
    const parts = planParts(this.params.seed, note.amount, this.params.level);
    for (const [index, part] of parts.entries()) {
      const remaining = parts.slice(index).reduce((latest, entry) => Math.max(latest, entry.at), 0);
      this.#emit({ type: "eta", remainingMs: Math.max(0, this.params.startedAt + remaining - this.#clock.now()) });
      await this.#clock.sleepUntil(this.params.startedAt + part.at);
      await this.#exitPart(index, parts);
    }
    this.#emit({ type: "done" });
  }
}

/** Starts a move: returns the deposit address, the exact amount, the deadline and the transfer code. */
export async function startMove(input: StartMoveInput, deps: MoveDeps): Promise<StartedMove> {
  const clock = deps.clock ?? realClock;
  const shortSeed = input.shortSeed ?? (input.seed ? undefined : globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const seed = input.seed ?? expandSeed(shortSeed!);
  // A short code carries the start in whole seconds; the schedule starts there too, so a resumed move plans the same times.
  const startedAt = shortSeed ? Math.floor(clock.now() / 1000) * 1000 : clock.now();
  const destination = input.destination ?? ("11111111111111111111111111111111" as Address);
  const level = input.b2Destination ? "fast" : (input.level ?? "standard");
  const move = new Move(
    {
      seed,
      amount: input.amount,
      destination,
      ...(input.b2Destination ? { b2Destination: input.b2Destination } : {}),
      level,
      entryMm: input.entryMm,
      exitMm: input.exitMm,
      startedAt,
      ...(shortSeed ? { shortSeed } : {}),
    },
    deps,
  );
  return { ...(await move.start()), code: move.code, move };
}

/** A move from its transfer code alone. */
export function resumeMove(code: string, deps: MoveDeps): Move {
  return new Move(decodeCode(code), deps);
}

export { planParts };
