import { address as toAddress, generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { RelayClient, decodeVaultPayee, type B2Connection, type VaultConfig } from "b2-core";
import {
  Chain,
  LIMITS,
  CodeChecksumError,
  Move,
  decodeCode,
  entryAmounts,
  expandSeed,
  isShortCode,
  parseShortCode,
  resolveCode,
  exitAmounts,
  planParts,
  spreadOf,
  startMove,
  type Clock,
  type Level,
  type MoveDeps,
  type MoveEvent,
  type Terms,
} from "b2-settlement-client";
import { CONFIG } from "./config.js";
import { get, put, remove } from "./db.js";
import { AppError, messageFor } from "./messages.js";
import { BusyRelay } from "./relay-busy.js";
import { KNOWN_PROGRAMS } from "./send-privately-copy.js";

const STORE = "send-privately";
const BUSY = messageFor("MOVE_BUSY");
const SOL_1 = 1_000_000_000n;

export type MoveProgressEvent =
  | { readonly type: "move"; readonly phase: "busy" | "ok" | "preparing" | "prepared" }
  | { readonly type: "move"; readonly phase: "deposit-seen"; readonly amount: string }
  | { readonly type: "move"; readonly phase: "private"; readonly value: string }
  | { readonly type: "move"; readonly phase: "part"; readonly part: number; readonly parts: number; readonly amount: string; readonly remainingMs: number }
  | { readonly type: "move"; readonly phase: "eta"; readonly remainingMs: number }
  | { readonly type: "move"; readonly phase: "returned"; readonly reason: "wrong-amount" | "expired" }
  | { readonly type: "move"; readonly phase: "refund-confirm"; readonly defaultAddress: string; readonly amount: string; readonly reason: "wrong-amount" | "expired" }
  | { readonly type: "move"; readonly phase: "part-retrying"; readonly part: number; readonly attempt: number }
  | { readonly type: "move"; readonly phase: "part-refunded"; readonly part: number }
  | { readonly type: "move"; readonly phase: "done"; readonly delivered: string; readonly parts: number; readonly fees: string; readonly durationMs: number; readonly claimSignature?: string }
  | { readonly type: "move"; readonly phase: "plan"; readonly plan: readonly PlannedPart[]; readonly nextInMs: number };

/** A planned part: its payout (SOL) and when it is due, as ms from now when sent. */
export interface PlannedPart {
  readonly amount: string;
  readonly dueInMs: number;
  /** When it arrived (ms since epoch, page clock), once delivered. */
  readonly arrivedAt?: number;
}

interface StoredMove {
  code: string;
  depositAddress: string;
  amount: string;
  deadline: number;
  level: Level;
  delivered: string;
  parts: number;
  arrived: number;
  remainingMs: number;
  phase: "deposit" | "private" | "delivering" | "done" | "returned";
  reason?: "wrong-amount" | "expired";
  entryOnly?: boolean;
  b2Destination?: string;
  claimSignature?: string;
  /** The planned parts (payout, due time on the move's clock), from the private value on. */
  plan?: { amount: string; at: number; arrivedAt?: number }[];
  startedAt?: number;
}

export interface MoveQuoteView {
  readonly level: Level;
  readonly entryOnly?: boolean;
  readonly receiver: string;
  readonly parts: number;
  readonly fees: string;
  /** Each part of `fees`, in SOL: the exit fees (B2's), the entry spread and the exit spreads. */
  readonly breakdown: { readonly b2: string; readonly entrySpread: string; readonly exitSpread: string };
}

/** Percentages of the amount, from the market makers' /config. */
export interface MoveRatesView {
  readonly b2: string;
  readonly mm: string;
  readonly total: string;
  /** The smaller of the two market makers' published maximum moves, lamports. */
  readonly maxLamports: string;
}

export interface MoveStartView {
  readonly depositAddress: string;
  readonly amount: string;
  readonly deadline: number;
  readonly code: string;
  readonly level: Level;
  readonly entryOnly?: boolean;
}

export interface MoveStateView {
  readonly active: boolean;
  readonly depositAddress?: string;
  readonly amount?: string;
  readonly deadline?: number;
  readonly level?: Level;
  readonly entryOnly?: boolean;
  readonly claimSignature?: string;
  readonly phase?: StoredMove["phase"];
  readonly reason?: StoredMove["reason"];
  readonly delivered?: string;
  readonly parts?: number;
  readonly arrived?: number;
  readonly fees?: string;
  readonly remainingMs?: number;
  readonly localnet?: boolean;
  readonly plan?: readonly PlannedPart[];
  readonly startedAt?: number;
  readonly destination?: string;
}

function sol(lamportsValue: bigint): string {
  const digits = lamportsValue.toString().padStart(10, "0");
  const frac = digits.slice(-9).replace(/0+$/, "");
  return frac ? `${digits.slice(0, -9)}.${frac}` : digits.slice(0, -9);
}

/** The smaller of the two market makers' published maximum moves. */
function publishedMaxMove(entry: Terms, exit: Terms): bigint {
  const a = BigInt(entry.maxMoveLamports);
  const b = BigInt(exit.maxMoveLamports);
  return a < b ? a : b;
}

/** Basis points as a percentage (7.5 is "0.075"), trailing zeros dropped. */
function percent(bps: number): string {
  const tenths = BigInt(Math.round(bps * 10));
  const frac = (tenths % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
  return frac ? `${tenths / 1000n}.${frac}` : (tenths / 1000n).toString();
}

export function parseMoveAmount(text: string, maxMove: bigint = LIMITS.maxMove): bigint {
  const typed = text.trim();
  if (!/^\d*\.?\d*$/.test(typed) || typed === "" || typed === ".") throw new AppError("AMOUNT_INVALID", "Enter an amount in SOL.");
  const [whole = "", fraction = ""] = typed.split(".");
  if (fraction.length > 9) throw new AppError("AMOUNT_INVALID", "Use at most 9 digits after the point.");
  const amount = BigInt(`${whole || "0"}${fraction.padEnd(9, "0")}`);
  if (amount < LIMITS.minMove) throw new AppError("AMOUNT_INVALID", `The minimum is ${sol(LIMITS.minMove)} SOL.`);
  if (amount > maxMove) throw new AppError("AMOUNT_INVALID", `The maximum is ${sol(maxMove)} SOL.`);
  return amount;
}

export function parseDestination(text: string, vaultProgramId: string): Address {
  let value: Address;
  try {
    value = toAddress(text.trim());
  } catch {
    throw new AppError("ADDRESS_INVALID", messageFor("ADDRESS_INVALID"));
  }
  if (KNOWN_PROGRAMS.has(value) || value === vaultProgramId) throw new AppError("ADDRESS_INVALID", "That address is a known program.");
  return value;
}

export function parseMoveDestination(text: string, vaultProgramId: string): { readonly kind: "b2"; readonly b2: string } | { readonly kind: "solana"; readonly address: Address } {
  const trimmed = text.trim();
  if (trimmed.startsWith("b2:")) {
    try {
      decodeVaultPayee(trimmed);
    } catch {
      throw new AppError("ADDRESS_INVALID", "That is not a valid B2 address.");
    }
    return { kind: "b2", b2: trimmed };
  }
  return { kind: "solana", address: parseDestination(trimmed, vaultProgramId) };
}

class ControllableClock implements Clock {
  #offset = 0;
  #wake: () => void = () => undefined;
  now(): number {
    return Date.now() + this.#offset;
  }
  sleepUntil(time: number): Promise<void> {
    return new Promise((resolve) => {
      const tick = (): void => {
        if (this.now() >= time) {
          resolve();
          return;
        }
        const timer = setTimeout(tick, Math.min(250, Math.max(10, time - this.now())));
        this.#wake = () => {
          clearTimeout(timer);
          tick();
        };
      };
      tick();
    });
  }
  advance(ms: number): void {
    this.#offset += ms;
    this.#wake();
  }
}

export class MoveRunner {
  readonly #connect: () => Promise<B2Connection>;
  readonly #connectExit: () => Promise<B2Connection>;
  readonly #vault: () => VaultConfig;
  readonly #prepare: () => Promise<void>;
  readonly #emit: (event: MoveProgressEvent) => void;
  readonly #relayFetch: typeof fetch;
  readonly #pool: NonNullable<MoveDeps["pool"]>;
  readonly #clock = new ControllableClock();
  #running: Promise<void> | undefined;
  #stored: StoredMove | undefined;
  /** Entry refund: the UI answers via confirmRefund(). */
  #refundWait: { resolve: (address: Address) => void; reject: (error: Error) => void } | undefined;
  /** An exit part hit its retry limit; done must not paint as a successful delivery. */
  #partStuck = false;
  /** Last completed move's entry claim signature (kept after done clears #stored). */
  #lastClaimSignature: string | undefined;
  /** The seed each level's last quote planned its parts with, so the move started from it delivers what was quoted. */
  #quoteSeeds = new Map<Level, { amount: bigint; shortSeed: Uint8Array }>();
  /** Both market makers' /config, read once per rates() call. */
  #terms: Promise<{ entry: Terms; exit: Terms }> | undefined;

  /**
   * `connect`: the entry side's RPC (J and its funder); `connectExit`: the exit side's (each J' and the destination);
   * `pool`: the pool state the moves' tree reads wait for, loading from when the screen opens.
   */
  constructor(connect: () => Promise<B2Connection>, connectExit: () => Promise<B2Connection>, vault: () => VaultConfig, prepare: () => Promise<void>, emit: (event: MoveProgressEvent) => void, relayFetch: typeof fetch, pool: NonNullable<MoveDeps["pool"]>) {
    this.#connect = connect;
    this.#connectExit = connectExit;
    this.#vault = vault;
    this.#prepare = prepare;
    this.#emit = emit;
    this.#relayFetch = relayFetch;
    this.#pool = pool;
  }

  #mmFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const origin = new URL(url).origin;
    const allowed = [CONFIG.entryMm, CONFIG.exitMm].filter(Boolean).map((base) => new URL(base).origin);
    if (!allowed.includes(origin)) return Promise.reject(new Error("refusing a request to an origin the app does not use"));
    return fetch(input, init);
  };

  async #deps(onEvent: (event: MoveEvent) => void): Promise<MoveDeps> {
    const [entryConn, exitConn] = await Promise.all([this.#connect(), this.#connectExit()]);
    return {
      entryConn,
      exitConn,
      config: this.#vault(),
      relay: new BusyRelay(new RelayClient(CONFIG.relayUrl, this.#relayFetch)),
      fetch: this.#mmFetch,
      clock: this.#clock,
      pollMs: 1_000,
      pool: this.#pool,
      onEvent,
      onError: () => this.#emit({ type: "move", phase: "busy" }),
      confirmRefund: (info) =>
        new Promise<Address>((resolve, reject) => {
          this.#refundWait = { resolve, reject };
          this.#emit({
            type: "move",
            phase: "refund-confirm",
            defaultAddress: info.defaultAddress ?? "",
            amount: sol(info.amount),
            reason: info.reason,
          });
        }),
    };
  }

  /** Preview from cached /config only: no POST /quote while the user types. */
  async quote(amountText: string, destination: string, level: Level): Promise<MoveQuoteView> {
    if (!CONFIG.sendPrivately) throw new AppError("FORBIDDEN", "Not allowed.");
    const dest = parseMoveDestination(destination, CONFIG.vaultProgramId);
    const shortSeed = crypto.getRandomValues(new Uint8Array(16));
    const seed = expandSeed(shortSeed);
    try {
      const terms = await this.#readTerms();
      const entrySpread = spreadOf(terms.entry);
      if (dest.kind === "b2") {
        const amount = parseMoveAmount(amountText, BigInt(terms.entry.maxMoveLamports));
        const { spread, value } = entryAmounts(amount, entrySpread);
        this.#quoteSeeds.set("fast", { amount, shortSeed });
        return { level: "fast", entryOnly: true, receiver: sol(value), parts: 1, fees: sol(spread), breakdown: { b2: sol(0n), entrySpread: sol(spread), exitSpread: sol(0n) } };
      }
      const amount = parseMoveAmount(amountText, publishedMaxMove(terms.entry, terms.exit));
      const exitSpread = spreadOf(terms.exit);
      const { spread, value } = entryAmounts(amount, entrySpread);
      const parts = planParts(seed, value, level);
      let receiver = 0n;
      let b2 = 0n;
      let exitSpreads = 0n;
      for (const part of parts) {
        const expected = exitAmounts(part.value, exitSpread);
        receiver += expected.payout;
        b2 += expected.fee;
        exitSpreads += expected.spread;
      }
      this.#quoteSeeds.set(level, { amount, shortSeed });
      return { level, receiver: sol(receiver), parts: parts.length, fees: sol(amount - receiver), breakdown: { b2: sol(b2), entrySpread: sol(spread), exitSpread: sol(exitSpreads) } };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("MOVE_BUSY", BUSY);
    }
  }

  /** The fee rates in both market makers' /config: the exit's B2 protocol fee, and the two spreads. */
  async rates(): Promise<MoveRatesView> {
    if (!CONFIG.sendPrivately) throw new AppError("FORBIDDEN", "Not allowed.");
    this.#terms = undefined;
    try {
      const { entry, exit } = await this.#readTerms();
      const mm = entry.spreadBps + exit.spreadBps;
      return { b2: percent(exit.protocolFeeBps), mm: percent(mm), total: percent(exit.protocolFeeBps + mm), maxLamports: publishedMaxMove(entry, exit).toString() };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("MOVE_BUSY", BUSY);
    }
  }

  #readTerms(): Promise<{ entry: Terms; exit: Terms }> {
    const read = async (base: string) => {
      const response = await this.#mmFetch(`${base}/config`, { method: "GET" });
      if (!response.ok) throw new AppError("MOVE_BUSY", BUSY);
      return (await response.json()) as Terms;
    };
    this.#terms ??= Promise.all([read(CONFIG.entryMm), read(CONFIG.exitMm)]).then(([entry, exit]) => ({ entry, exit }));
    this.#terms.catch(() => (this.#terms = undefined));
    return this.#terms;
  }

  async start(amountText: string, destination: string, level: Level): Promise<MoveStartView> {
    if (!CONFIG.sendPrivately) throw new AppError("FORBIDDEN", "Not allowed.");
    const dest = parseMoveDestination(destination, CONFIG.vaultProgramId);
    try {
      const terms = await this.#readTerms();
      const entryOnly = dest.kind === "b2";
      const maxMove = entryOnly ? BigInt(terms.entry.maxMoveLamports) : publishedMaxMove(terms.entry, terms.exit);
      const amount = parseMoveAmount(amountText, maxMove);
      const deps = await this.#deps((event) => this.#onChainEvent(event));
      const chosenLevel: Level = entryOnly ? "fast" : level;
      const quoted = this.#quoteSeeds.get(chosenLevel);
      const shortSeed = quoted?.amount === amount ? quoted.shortSeed : undefined;
      const started = await startMove(
        entryOnly
          ? { amount, b2Destination: dest.b2, entryMm: CONFIG.entryMm, exitMm: CONFIG.exitMm, ...(shortSeed ? { shortSeed } : {}) }
          : { amount, destination: dest.address, level: chosenLevel, entryMm: CONFIG.entryMm, exitMm: CONFIG.exitMm, ...(shortSeed ? { shortSeed } : {}) },
        deps,
      );
      this.#partStuck = false;
      this.#lastClaimSignature = undefined;
      this.#stored = {
        code: started.code,
        depositAddress: started.depositAddress,
        amount: started.amount.toString(),
        deadline: started.deadline,
        level: chosenLevel,
        delivered: "0",
        parts: entryOnly ? 1 : 0,
        arrived: 0,
        remainingMs: 0,
        phase: "deposit",
        ...(entryOnly ? { entryOnly: true, b2Destination: dest.b2 } : {}),
      };
      await put("meta", STORE, this.#stored);
      this.#follow(started.move);
      return { depositAddress: started.depositAddress, amount: sol(started.amount), deadline: started.deadline, code: started.code, level: chosenLevel, ...(entryOnly ? { entryOnly: true } : {}) };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("MOVE_BUSY", BUSY);
    }
  }

  async resume(code?: string): Promise<MoveStateView> {
    if (!CONFIG.sendPrivately) throw new AppError("FORBIDDEN", "Not allowed.");
    const stored = this.#stored ?? (await get<StoredMove>("meta", STORE));
    const raw = (code ?? "").trim() || stored?.code;
    if (!raw) throw new AppError("MOVE_CODE", "Enter a transfer code.");
    try {
      if (isShortCode(raw)) parseShortCode(raw);
      else decodeCode(raw);
    } catch (error) {
      throw new AppError("MOVE_CODE", error instanceof CodeChecksumError ? error.message : "That is not a transfer code.");
    }
    if (this.#running) return this.view();
    try {
      const params = await resolveCode(raw, { entryMm: CONFIG.entryMm, exitMm: CONFIG.exitMm }, this.#mmFetch);
      const deps = await this.#deps((event) => this.#onChainEvent(event));
      this.#partStuck = false;
      this.#lastClaimSignature = undefined;
      const entryOnly = Boolean(params.b2Destination);
      this.#stored = stored
        ? { ...stored, code: raw, ...(entryOnly ? { entryOnly: true, b2Destination: params.b2Destination! } : {}) }
        : {
            code: raw,
            depositAddress: "",
            amount: params.amount.toString(),
            deadline: 0,
            level: params.level,
            delivered: "0",
            parts: entryOnly ? 1 : 0,
            arrived: 0,
            remainingMs: 0,
            phase: "deposit",
            ...(entryOnly ? { entryOnly: true, b2Destination: params.b2Destination! } : {}),
          };
      await put("meta", STORE, this.#stored);
      this.#follow(new Move(params, deps));
      return this.view();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("MOVE_BUSY", BUSY);
    }
  }

  async pay(): Promise<null> {
    if (CONFIG.network !== "localnet") throw new AppError("FORBIDDEN", "Not allowed.");
    const stored = this.#stored ?? (await get<StoredMove>("meta", STORE));
    if (!stored?.depositAddress) throw new AppError("MOVE_BUSY", BUSY);
    const amount = BigInt(stored.amount);
    const conn = await this.#connect();
    const signer = await generateKeyPairSigner();
    const signature = await conn.client.solanaRpc.requestAirdrop(signer.address, lamports(amount + SOL_1)).send();
    await conn.client.confirmTransaction(signature);
    await new Chain(conn, this.#vault()).transfer(signer, toAddress(stored.depositAddress), amount);
    return null;
  }

  advance(ms: number): null {
    if (CONFIG.network !== "localnet") throw new AppError("FORBIDDEN", "Not allowed.");
    this.#clock.advance(Number(ms) || 0);
    return null;
  }

  /** Answers a refund-confirm prompt: sweeps J to this address. */
  confirmRefund(addressText: string): null {
    if (!CONFIG.sendPrivately) throw new AppError("FORBIDDEN", "Not allowed.");
    const waiting = this.#refundWait;
    if (!waiting) throw new AppError("MOVE_BUSY", BUSY);
    const address = parseDestination(addressText, CONFIG.vaultProgramId);
    this.#refundWait = undefined;
    waiting.resolve(address);
    return null;
  }

  async view(): Promise<MoveStateView> {
    const stored = this.#stored ?? (await get<StoredMove>("meta", STORE));
    if (!stored) return { active: false, localnet: CONFIG.network === "localnet", ...(this.#lastClaimSignature ? { claimSignature: this.#lastClaimSignature } : {}) };
    const amount = BigInt(stored.amount);
    const delivered = BigInt(stored.delivered);
    return {
      active: stored.phase !== "done" && stored.phase !== "returned",
      depositAddress: stored.depositAddress,
      amount: sol(amount),
      deadline: stored.deadline,
      level: stored.level,
      ...(stored.entryOnly ? { entryOnly: true } : {}),
      ...(stored.claimSignature ? { claimSignature: stored.claimSignature } : this.#lastClaimSignature ? { claimSignature: this.#lastClaimSignature } : {}),
      phase: stored.phase,
      ...(stored.reason ? { reason: stored.reason } : {}),
      delivered: sol(delivered),
      parts: stored.parts,
      arrived: stored.arrived,
      fees: sol(amount - delivered),
      remainingMs: stored.remainingMs,
      ...(stored.plan ? { plan: this.#planView(stored) } : {}),
      ...(stored.startedAt ? { startedAt: stored.startedAt } : {}),
      ...(this.#params(stored) ? { destination: this.#params(stored)!.destination } : {}),
      localnet: CONFIG.network === "localnet",
    };
  }

  async peek(): Promise<{ active: boolean } | null> {
    const stored = await get<StoredMove>("meta", STORE);
    if (!stored || stored.phase === "done" || stored.phase === "returned") return null;
    this.#stored = stored;
    return { active: true };
  }

  #follow(move: Move): void {
    this.#running ??= (async () => {
      void this.#prepare();
      await move.run();
    })()
      .catch(() => this.#emit({ type: "move", phase: "busy" }))
      .finally(() => {
        this.#running = undefined;
      });
  }

  #onChainEvent(event: MoveEvent): void {
    const stored = this.#stored;
    if (!stored) return;
    this.#emit({ type: "move", phase: "ok" });
    if (event.type === "preparing" || event.type === "prepared") {
      this.#emit({ type: "move", phase: event.type });
      return;
    }
    if (event.type === "deposit-seen") {
      stored.phase = "deposit";
      void this.#save();
      this.#emit({ type: "move", phase: "deposit-seen", amount: sol(event.amount) });
      return;
    }
    if (event.type === "private") {
      stored.phase = "private";
      if (event.signature) {
        stored.claimSignature = event.signature;
        this.#lastClaimSignature = event.signature;
      }
      if (stored.entryOnly) {
        stored.delivered = event.value.toString();
        stored.parts = 1;
        stored.arrived = 1;
        const params = this.#params(stored);
        if (params) stored.startedAt = params.startedAt;
      } else {
        this.#plan(stored, event.value);
      }
      void this.#save();
      this.#emit({ type: "move", phase: "private", value: sol(event.value) });
      if (stored.plan) this.#emit({ type: "move", phase: "plan", plan: this.#planView(stored), nextInMs: this.#nextIn(stored) });
      return;
    }
    if (event.type === "eta") {
      stored.remainingMs = event.remainingMs;
      this.#emit({ type: "move", phase: "eta", remainingMs: event.remainingMs });
      if (stored.plan) this.#emit({ type: "move", phase: "plan", plan: this.#planView(stored), nextInMs: this.#nextIn(stored) });
      return;
    }
    if (event.type === "part-delivered") {
      stored.phase = "delivering";
      stored.parts = event.parts;
      stored.arrived = event.part + 1;
      stored.delivered = (BigInt(stored.delivered) + event.amount).toString();
      const planned = stored.plan?.[event.part];
      if (planned) {
        planned.arrivedAt = Date.now();
        planned.amount = sol(event.amount);
      }
      void this.#save();
      if (stored.plan) this.#emit({ type: "move", phase: "plan", plan: this.#planView(stored), nextInMs: this.#nextIn(stored) });
      this.#emit({ type: "move", phase: "part", part: stored.arrived, parts: event.parts, amount: sol(event.amount), remainingMs: stored.remainingMs });
      return;
    }
    if (event.type === "entry-refunded") {
      const reason = event.reason;
      this.#stored = undefined;
      void remove("meta", [STORE]);
      this.#emit({ type: "move", phase: "returned", reason });
      return;
    }
    if (event.type === "part-retrying") {
      this.#emit({ type: "move", phase: "part-retrying", part: event.part, attempt: event.attempt });
      return;
    }
    if (event.type === "part-refunded") {
      this.#partStuck = true;
      this.#emit({ type: "move", phase: "part-refunded", part: event.part });
      return;
    }
    if (event.type === "done") {
      if (this.#partStuck) {
        this.#partStuck = false;
        this.#stored = undefined;
        void remove("meta", [STORE]);
        return;
      }
      if (BigInt(stored.delivered) === 0n && stored.phase !== "delivering" && stored.phase !== "private") return;
      const amount = BigInt(stored.amount);
      const delivered = BigInt(stored.delivered);
      const parts = stored.parts || stored.arrived;
      const fees = sol(amount - delivered);
      const durationMs = stored.startedAt ? Math.max(0, this.#clock.now() - stored.startedAt) : 0;
      const claimSignature = stored.claimSignature ?? this.#lastClaimSignature;
      this.#stored = undefined;
      void remove("meta", [STORE]);
      this.#emit({ type: "move", phase: "done", delivered: sol(delivered), parts, fees, durationMs, ...(claimSignature ? { claimSignature } : {}) });
    }
  }

  /** The move's seed, level and start from its code; undefined for a code that does not parse. */
  #params(stored: StoredMove): { seed: Uint8Array; level: Level; startedAt: number; destination: string } | undefined {
    try {
      if (isShortCode(stored.code)) {
        const parsed = parseShortCode(stored.code);
        return { seed: parsed.seed, level: parsed.level, startedAt: parsed.startedAt, destination: parsed.b2Destination ?? parsed.destination };
      }
      const params = decodeCode(stored.code);
      return { seed: params.seed, level: params.level, startedAt: params.startedAt, destination: params.b2Destination ?? params.destination };
    } catch {
      return undefined;
    }
  }

  /** The parts the move will deliver, planned from its seed exactly as the settlement client plans them. */
  #plan(stored: StoredMove, value: bigint): void {
    if (stored.plan) return;
    const params = this.#params(stored);
    if (!params) return;
    stored.startedAt = params.startedAt;
    stored.plan = planParts(params.seed, value, params.level).map((part) => ({ amount: sol(exitAmounts(part.value).payout), at: params.startedAt + part.at }));
    stored.parts = stored.plan.length;
  }

  #planView(stored: StoredMove): PlannedPart[] {
    const now = this.#clock.now();
    return (stored.plan ?? []).map((part) => ({ amount: part.amount, dueInMs: Math.max(0, part.at - now), ...(part.arrivedAt ? { arrivedAt: part.arrivedAt } : {}) }));
  }

  #nextIn(stored: StoredMove): number {
    const next = stored.plan?.find((part) => !part.arrivedAt);
    return next ? Math.max(0, next.at - this.#clock.now()) : 0;
  }

  async #save(): Promise<void> {
    if (this.#stored) await put("meta", STORE, this.#stored);
  }

  async #clear(): Promise<void> {
    await remove("meta", [STORE]);
    this.#stored = undefined;
  }
}
