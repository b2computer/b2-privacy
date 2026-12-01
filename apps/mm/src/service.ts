// The market maker: JSON over HTTP, one session per random 32-byte id (also
// the DLEQ context), sessions sealed in SQLite, and a watcher that refunds,
// sweeps, recovers and prunes. Entry: the user's public SOL at J for a private
// lock note the user claims. Exit: the user's private lock note for public SOL
// at J'. Every step that moves funds records its intent first, so a process
// killed at any point continues without paying twice.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Signature,
  type SignatureBytes,
  type TransactionSigner,
} from "@solana/kit";
import { B2Keys, B2Wallet, MemoryStateStore, decodeVaultPayee, encodeVaultRequest, readTreasuryOwner, sendPreparedVault, type B2Connection, type FoundVaultUtxo, type VaultConfig, type VaultLockSpend } from "b2-core";
import {
  Chain,
  DEFAULT_SPREAD,
  EXIT_FEE_BPS,
  LIMITS,
  SWEEP_FEE,
  allowAll,
  entryAmounts,
  exitAmounts,
  fromHex,
  hex,
  sameTerms,
  termsFromJson,
  termsToJson,
  transferInstruction,
  vaultLockTerms,
  viewer,
  type Health,
  type LockTermsJson,
  type Opening,
  type Quote,
  type Screening,
  type Side,
  type Spread,
  type Status,
  type Terms,
} from "b2-settlement-client";
import * as sc from "b2-settlement-crypto";
import { recordFeeOpening } from "./fees.ts";
import { Operations } from "./ops.ts";
import { Store } from "./store.ts";

export interface Misbehaviour {
  /** Entry: lock less than the quoted value. */
  readonly lockValue?: boolean;
  /** Entry: lock to a reveal key that is not the quoted one. */
  readonly lockKeys?: boolean;
  /** Entry: a late-claim slot earlier than the quoted one. */
  readonly earlyLateClaim?: boolean;
  /** A DLEQ proof for another context. */
  readonly badDleq?: boolean;
  /** Entry: never release w. */
  readonly withholdCode?: boolean;
  /** Exit: never fund J'. */
  readonly neverFund?: boolean;
  /** Entry: the opening names the quoted value, the note on chain holds less. */
  readonly lockChainValue?: boolean;
  /** Tests: the watcher runs one round, then stops (the watchdog must say so). */
  readonly stopWatcher?: boolean;
  /** Entry: the opening names the quoted terms, the note on chain is locked to other ones (another commitment). */
  readonly lockChainTerms?: boolean;
  /** Entry: no lock; the opening names a failed transaction. */
  readonly lockFailedTx?: boolean;
}

export interface MarketMakerConfig {
  readonly role: "entry" | "exit" | "both";
  /** 0 picks a free port. */
  readonly port: number;
  /** The address to listen on; loopback by default. */
  readonly host?: string;
  readonly dbPath: string;
  /** Seals every session record (AES-256-GCM): 32 bytes. */
  readonly dbKey: Uint8Array;
  /** Salts the client addresses the rate limit keeps (SHA-256), as the relay does. */
  readonly ipSalt: string;
  readonly conn: B2Connection;
  /** The vault program; its `transactionCache` (a file cache on a server) keeps the tree mirror across restarts. */
  readonly vault: VaultConfig;
  /**
   * A web snapshot (raw, not gzipped), imported when the cache holds no mirror
   * state yet: the first start replays from it instead of from the pool's
   * first transaction. Checked against the chain as the web app checks it.
   */
  readonly snapshot?: Uint8Array;
  /** The private balance's wallet. */
  readonly mnemonic: string;
  /** Pays the vault transactions; never funds or sweeps a J. */
  readonly feePayer: TransactionSigner;
  /** Exit: fund J' in turn. */
  readonly hotWallets: readonly TransactionSigner[];
  /** Entry: where swept J balances go. */
  readonly sweepTo: Address;
  /** Slots after the quote. */
  readonly deadlines?: { readonly entryRefund: bigint; readonly entryLateClaim: bigint; readonly exitRefund: bigint; readonly exitLateClaim?: bigint };
  readonly limits?: typeof LIMITS;
  readonly spread?: Spread;
  /** Ceiling on the largest move (entry amount, exit value) quoted; effective max is min of this and 40% of inventory. */
  readonly maxMove?: bigint;
  /** Ceiling on open-session lamports; effective cap is 80% of inventory when inventory is known. */
  readonly maxInFlight?: bigint;
  /** Ceiling on entry locks the user has not funded yet (default 20% of inventory). */
  readonly maxUnfunded?: bigint;
  /** A second, independent RPC: every payment this market maker relies on must be finalized on both before it pays out. */
  readonly conn2?: B2Connection;
  /** Inventory to keep; sweep-excess moves the rest to the owner. */
  readonly hotTarget?: bigint;
  /** Target inventory for rebalancing (default: half the pair's total when the peer reports). */
  readonly targetInventory?: bigint;
  /** The other market maker's internal URL (private network); authenticated with peerSecret. */
  readonly peerUrl?: string;
  readonly peerSecret?: string;
  /** Admin token for pause / resume / withdraw (Bearer). */
  readonly adminToken?: string;
  /** The treasury wallet's reusable address (public): fee notes are encrypted to its viewing key; its claim must be the config account's. */
  readonly treasury?: { readonly viewingPublicKey: Uint8Array; readonly claim: Uint8Array };
  /** Entry: the public wallet that receives top-ups (shielded above the reserve) and swept J balances (kept to pay MM2). */
  readonly topUpWallet?: TransactionSigner;
  /** Lamports left unshielded on the top-up wallet (default 50_000_000). */
  readonly topUpReserve?: bigint;
  readonly rebalanceWindowMs?: number;
  readonly topUpSpacingMs?: number;
  readonly rebalanceCheckMs?: number;
  /** Finished sessions (and quotes never taken) are deleted this long after their last change. */
  readonly retentionMs?: number;
  /** Sweeps of J and recoveries of J' wait a random delay in this range. */
  readonly sweepDelayMs?: { readonly min: number; readonly max: number };
  /** Requests per client address per minute. */
  readonly rateLimitPerMinute?: number;
  /** Behind a reverse proxy on this machine: a loopback connection's client address is the last X-Forwarded-For entry. */
  readonly trustProxy?: boolean;
  /** Origins that get CORS headers; "*" for any. */
  readonly allowedOrigins?: readonly string[];
  readonly pollMs?: number;
  readonly screening?: Screening;
  readonly misbehave?: Misbehaviour;
  /** Errors the service swallows (an operation retried, a 500): their messages, never a secret. */
  readonly log?: (line: string) => void;
  /** Tests: called after a session moves to a new state is persisted. */
  readonly afterSave?: (state: State, side: Side) => void;
  /** The circuit breaker: quoting stops on both market makers when the pair's net worth is this far below its high-water mark (default 1 SOL). */
  readonly breakerDrop?: bigint;
  /** How often the breaker checks (default 30 s); also after every finished session. */
  readonly breakerCheckMs?: number;
  /** New sessions only while those started in the last hour stay under this (default 3 × the current maximum move). */
  readonly maxHourly?: bigint;
  /** Tests: the hourly cap's window (default one hour). */
  readonly hourlyWindowMs?: number;
  /** MM1 merges its private notes while idle (default true). */
  readonly mergeNotes?: boolean;
  /** Tests: how long a quote not taken holds back merging and counts toward the hourly cap (default 2 minutes). */
  readonly quoteHoldMs?: number;
  /** POSTed a short JSON message (no addresses, no amounts) on a breaker trip or a new watchdog alert. */
  readonly alertWebhook?: string;
}

/** The breaker's persisted state: the high-water mark of the pair's adjusted net worth, whether it tripped, what the owner took out. */
interface Breaker {
  readonly mark?: string;
  readonly tripped: boolean;
  /** Lamports the owner's withdraw and sweep-excess commands took from this market maker. */
  readonly withdrawn: string;
}

const DEADLINES = { entryRefund: 2_250n, entryLateClaim: 216_000n, exitRefund: 4_500n, exitLateClaim: 216_000n };
const BREAKER_DROP = 1_000_000_000n;
const HOUR_MS = 60 * 60 * 1000;
/** A quote not taken within this counts no more toward the hourly cap. */
const QUOTE_HOLD_MS = 2 * 60 * 1000;
const FEE_PAYER_LOW = 50_000_000n;
const NEAR_DEADLINE_SLOTS = 20_000n;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
const INVENTORY_TTL_MS = 10_000;

export type State = "quoted" | "session" | "locked" | "authorized" | "funded" | "claimed" | "swept" | "refunded" | "recovered" | "closed";
const DONE: State[] = ["swept", "refunded", "claimed", "recovered", "closed"];
/** Sessions that hold no funds: quotes never taken, and finished ones. */
const IDLE: State[] = ["quoted", ...DONE];

interface Session {
  readonly id: string;
  readonly side: Side;
  state: State;
  readonly quote: Quote;
  /** The market maker's share and reveal key secret. */
  readonly m: string;
  readonly rho: string;
  /** Entry: w. */
  readonly code?: string;
  user?: { readonly ed: string; readonly bj: string; readonly key: string; readonly lockViewingSecret: string };
  address?: string;
  opening?: Opening;
  /** Entry: the lock about to be made (its terms, value and refund request), recorded before it is sent. */
  pendingLock?: { readonly terms: LockTermsJson; readonly value: string; readonly request: string };
  /** The vault request its proceeds go to: the entry lock's O_r, the exit claim's payment. */
  ownRequest?: string;
  /** Exit: the hot wallet chosen to fund J', recorded before it pays. */
  fundingWallet?: string;
  funded?: { readonly signature: string; readonly wallet: string };
  claimSignature?: string;
  /** When the sweep of J (entry) or recovery of J' (exit) may run (ms). */
  sweepAt?: number;
  /** Entry: the salted hash of the client address that asked for the lock (behind the proxy). */
  clientKey?: string;
  /** When it was quoted (ms): the hourly cap counts it for an hour. */
  startedAt?: number;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** An error's message and, for a failed simulation, the program logs' last lines (never a key or URL). */
function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const logs = (error as { context?: { logs?: unknown } } | undefined)?.context?.logs;
  return Array.isArray(logs) && logs.length > 0 ? `${message} [${logs.slice(-3).map(String).join(" / ")}]` : message;
}

/** The rate-limit key: an IPv4 address, or the /64 prefix of an IPv6 address (as the relay's). */
function rateKey(address: string | undefined): string {
  if (!address) return "unknown";
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  if (!plain.includes(":")) return plain;
  const [head = "", tail = ""] = plain.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = plain.includes("::") ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export class MarketMaker {
  readonly #config: MarketMakerConfig;
  readonly #store: Store;
  readonly #chain: Chain;
  readonly #chain2: Chain;
  readonly #server: Server;
  #alerts: { at: number; value: Promise<{ kind: string }[]> } | undefined;
  readonly #locks = new Map<string, Promise<unknown>>();
  readonly #hits = new Map<string, number[]>();
  #wallet: B2Wallet | undefined;
  #keys: B2Keys | undefined;
  #stopped = false;
  #paused = false;
  #watching: Promise<void> | undefined;
  #breaking: Promise<void> | undefined;
  #breakerDue = false;
  #strikes = 0;
  #lastWorth: bigint | undefined;
  readonly #pushed = new Set<string>();
  #lastWatch: number | null = null;
  #inventory: { at: number; value: Promise<"enough" | "low"> } | undefined;
  #inventoryLamports: { at: number; value: Promise<bigint> } | undefined;
  #pairLamports: { at: number; value: Promise<bigint> } | undefined;
  #ops!: Operations;
  url = "";
  /** Where the chain state came from at start: the snapshot, the chain cache, or (without a cache) the RPC on first use. */
  chainSource: "snapshot" | "cache" | "rpc" = "rpc";

  constructor(config: MarketMakerConfig) {
    if (!config.ipSalt) throw new Error("the rate limit's salt is required");
    this.#config = config;
    this.#store = new Store(config.dbPath, config.dbKey);
    this.#chain = new Chain(config.conn, config.vault);
    this.#chain2 = new Chain(config.conn2 ?? config.conn, config.vault);
    this.#server = createServer((request, response) => void this.#handle(request, response));
    this.#ops = new Operations({
      config: {
        role: config.role,
        vault: config.vault,
        feePayer: config.feePayer,
        hotWallets: config.hotWallets,
        ...(config.topUpWallet ? { topUpWallet: config.topUpWallet } : {}),
        ...(config.topUpReserve !== undefined ? { topUpReserve: config.topUpReserve } : {}),
        ...(config.targetInventory !== undefined ? { targetInventory: config.targetInventory } : {}),
        ...(config.peerUrl && config.peerSecret ? { peerUrl: config.peerUrl, peerSecret: config.peerSecret } : {}),
        ...(config.rebalanceWindowMs !== undefined ? { rebalanceWindowMs: config.rebalanceWindowMs } : {}),
        ...(config.topUpSpacingMs !== undefined ? { topUpSpacingMs: config.topUpSpacingMs } : {}),
        ...(config.rebalanceCheckMs !== undefined ? { rebalanceCheckMs: config.rebalanceCheckMs } : {}),
        ...(config.mergeNotes !== undefined ? { mergeNotes: config.mergeNotes } : {}),
        ...(config.log ? { log: config.log } : {}),
      },
      store: this.#store,
      chain: this.#chain,
      wallet: () => this.#wallet!,
      paused: () => this.#paused,
      idle: () => this.#mergeIdle(),
      changed: () => {
        this.#inventoryLamports = undefined;
        this.#pairLamports = undefined;
        this.#inventory = undefined;
      },
    });
  }

  async start(): Promise<this> {
    await sc.ready();
    this.#keys = await B2Keys.fromMnemonic(this.#config.mnemonic);
    const cache = this.#config.vault.transactionCache;
    this.#wallet = await B2Wallet.open({ mnemonic: this.#config.mnemonic, connection: this.#config.conn, sponsor: this.#config.feePayer, store: new MemoryStateStore(), vault: this.#config.vault, ...(cache ? { transactionCache: cache } : {}) });
    const cached = cache?.loadMirrorState ? (await cache.loadMirrorState()) !== undefined : false;
    if (cached) this.chainSource = "cache";
    else if (this.#config.snapshot && cache?.loadMirrorState) {
      const imported = await this.#wallet.importWebSnapshot(this.#config.snapshot);
      if (!imported.accepted) throw new Error(`the snapshot was refused: ${imported.rejection?.message ?? "rejected"}`);
      this.chainSource = "snapshot";
    }
    // With a chain cache (a server): in sync before serving. Without (localnet tests): on first use.
    if (cache) await this.#wallet.syncAll();
    if (this.#config.treasury) {
      const owner = await readTreasuryOwner(this.#config.conn, this.#config.vault);
      if (Buffer.compare(Buffer.from(owner), Buffer.from(this.#config.treasury.claim)) !== 0) throw new Error("the treasury address is not the treasury owner the config account names");
    }
    // Everything due (refunds, sweeps, recoveries, fundings) is settled before the first request is served.
    await this.#settleDue();
    if (this.#breaker().tripped) this.#paused = true;
    await new Promise<void>((resolve) => this.#server.listen(this.#config.port, this.#config.host ?? "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as { port: number }).port}`;
    this.#watching = this.#watch();
    this.#breaking = this.#breakerLoop();
    return this;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await new Promise((resolve) => this.#server.close(resolve));
    this.#server.closeAllConnections();
    await this.#watching;
    await this.#breaking;
    await Promise.allSettled([...this.#locks.values()]);
    this.#wallet?.destroy();
    this.#keys?.destroy();
    this.#store.close();
  }

  get feePayer(): Address {
    return this.#config.feePayer.address;
  }

  get #spread(): Spread {
    return this.#config.spread ?? DEFAULT_SPREAD;
  }

  get #limits(): typeof LIMITS {
    return this.#config.limits ?? LIMITS;
  }

  get #maxMoveCeiling(): bigint {
    return this.#config.maxMove ?? this.#limits.maxMove;
  }

  /** What this side spends: the private balance (entry), the hot wallets (exit); read at most every INVENTORY_TTL_MS. */
  async #ownInventory(): Promise<bigint> {
    if (!this.#inventoryLamports || Date.now() - this.#inventoryLamports.at > INVENTORY_TTL_MS) {
      const value = (async () => (this.#serves("entry") ? await this.#ops.privateBalance() : 0n) + (this.#serves("exit") ? await this.#ops.hotBalance() : 0n))();
      this.#inventoryLamports = { at: Date.now(), value };
      value.catch(() => (this.#inventoryLamports = undefined));
    }
    return this.#inventoryLamports.value;
  }

  /** MM1: its two largest private notes together, what one entry lock (at most two inputs) can spend; read like the inventory. */
  async #largestPair(): Promise<bigint> {
    if (!this.#pairLamports || Date.now() - this.#pairLamports.at > INVENTORY_TTL_MS) {
      const value = this.#ops.notes().then((notes) => (notes[0] ?? 0n) + (notes[1] ?? 0n));
      this.#pairLamports = { at: Date.now(), value };
      value.catch(() => (this.#pairLamports = undefined));
    }
    return this.#pairLamports.value;
  }

  /**
   * min(MM_MAX_MOVE_LAMPORTS, 40% of the current inventory); an exit part is also paid from one hot wallet, and an
   * entry lock from at most two private notes (its value, the amount less the spread, fits in the two largest).
   */
  async #maxMove(): Promise<bigint> {
    let most = ((await this.#ownInventory()) * 40n) / 100n;
    if (this.#serves("entry")) {
      const pair = await this.#largestPair();
      if (pair < most) most = pair;
      // The lock also has to fit under the unfunded cap.
      const exposure = this.#unfunded("").reduce((total, other) => total + BigInt(other.quote.value), 0n);
      const room = (await this.#maxUnfunded()) - exposure;
      if (room < most) most = room > 0n ? room : 0n;
    }
    if (this.#serves("exit")) {
      const largest = await this.#ops.largestHot();
      if (largest - 2n * SWEEP_FEE < most) most = largest > 2n * SWEEP_FEE ? largest - 2n * SWEEP_FEE : 0n;
    }
    return most < this.#maxMoveCeiling ? most : this.#maxMoveCeiling;
  }

  /** 80% of the inventory before the open sessions took their part; MM_MAX_IN_FLIGHT_LAMPORTS caps it when set. */
  async #maxInFlight(side: Side): Promise<bigint> {
    const share = (((await this.#ownInventory()) + this.#store.inFlight(side, IDLE)) * 80n) / 100n;
    const ceiling = this.#config.maxInFlight;
    return ceiling !== undefined && ceiling < share ? ceiling : share;
  }

  get #deadlines() {
    return { ...DEADLINES, ...this.#config.deadlines };
  }

  /** One operation at a time per session. */
  #serial<T>(id: string, run: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(id) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.#locks.set(id, next.catch(() => undefined));
    return next;
  }

  /** Persists the session; `afterSave` hears a change of state. */
  #save(session: Session, transition = true): void {
    this.#store.put(session.id, session.side, session.state, BigInt(session.side === "entry" ? session.quote.amount : session.quote.value), session);
    if (transition && DONE.includes(session.state)) this.#breakerDue = true;
    if (transition) this.#config.afterSave?.(session.state, session.side);
  }

  #session(id: unknown): Session {
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) throw new HttpError(400, "bad_session");
    const session = this.#store.get<Session>(id);
    if (!session) throw new HttpError(404, "no_session");
    return session;
  }

  #serves(side: Side): boolean {
    return this.#config.role === "both" || this.#config.role === side;
  }

  // ---- HTTP ------------------------------------------------------------------------------

  #cors(origin: string | undefined): Record<string, string> {
    const allowed = this.#config.allowedOrigins ?? ["https://app.b2privacy.org"];
    const base = { "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "86400", "cross-origin-resource-policy": "cross-origin" };
    const matched = origin !== undefined && allowed.some((entry) => entry === origin || (entry === "loopback" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)));
    if (matched) return { ...base, "access-control-allow-origin": origin, vary: "Origin" };
    return { vary: "Origin" };
  }

  #isLoopback(peer: string | undefined): boolean {
    return peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  }

  #proxiedClient(request: IncomingMessage): string | undefined {
    if (!this.#isLoopback(request.socket.remoteAddress)) return undefined;
    const forwarded = String(request.headers["x-forwarded-for"] ?? "").split(",").at(-1)?.trim();
    return forwarded || undefined;
  }

  /** Whether this client address is within its requests per minute; addresses are kept only as salted hashes. */
  #withinRate(request: IncomingMessage): boolean {
    const limit = this.#config.rateLimitPerMinute ?? 600;
    const peer = request.socket.remoteAddress;
    const client = this.#config.trustProxy ? this.#proxiedClient(request) : peer;
    if (!client) return false;
    const key = createHash("sha256").update(`${this.#config.ipSalt}\n${rateKey(client)}`).digest("hex");
    const now = Date.now();
    const recent = (this.#hits.get(key) ?? []).filter((at) => at > now - MINUTE_MS);
    if (recent.length >= limit) {
      this.#hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.#hits.set(key, recent);
    return true;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const cors = this.#cors(request.headers.origin);
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { ...cors, "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    };
    try {
      const url = new URL(request.url ?? "/", "http://mm");
      const privateRoute = url.pathname.startsWith("/admin/") || url.pathname.startsWith("/internal/");
      if (this.#config.trustProxy) {
        if (!this.#isLoopback(request.socket.remoteAddress) || (!privateRoute && !this.#proxiedClient(request))) {
          request.resume();
          return reply(403, { error: "forbidden" });
        }
      }
      if (request.method === "OPTIONS") {
        request.resume();
        response.writeHead(204, cors).end();
        return;
      }
      if (!privateRoute && !this.#withinRate(request)) {
        request.resume();
        return reply(429, { error: "rate_limited" });
      }
      if (request.method === "GET") {
        request.resume();
        if (url.pathname === "/status") return reply(200, this.#status(this.#session(url.searchParams.get("session"))));
        if (url.pathname === "/config") return reply(200, await this.#terms());
        if (url.pathname === "/health") return reply(200, await this.#health());
        if (url.pathname === "/alerts") return reply(200, await this.#alertsNow());
        if (url.pathname === "/admin/fees") {
          this.#requireAdmin(request);
          return reply(200, { openings: this.#store.fees().map((row) => row.opening) });
        }
        throw new HttpError(404, "not_found");
      }
      if (request.method !== "POST") throw new HttpError(404, "not_found");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>;
      } catch {
        throw new HttpError(400, "bad_json");
      }
      if (url.pathname.startsWith("/admin/")) {
        this.#requireAdmin(request);
        const admin: Record<string, () => Promise<unknown>> = {
          "/admin/pause": async () => {
            this.#paused = true;
            return { paused: true };
          },
          "/admin/resume": async () => {
            if (this.#breaker().tripped) {
              if (body["ackBreaker"] !== true) throw new HttpError(409, "breaker_tripped");
              this.#setBreaker({ tripped: false, withdrawn: this.#breaker().withdrawn });
              this.#strikes = 0;
              this.#lastWorth = undefined;
              this.#pushed.delete("breaker_tripped");
              this.#alertsCache();
            }
            this.#paused = false;
            return { paused: false };
          },
          "/admin/withdraw": () => this.#withdraw(body),
          "/admin/sweep-excess": () => this.#sweepExcess(body),
        };
        const handler = admin[url.pathname];
        if (!handler) throw new HttpError(404, "not_found");
        return reply(200, await handler());
      }
      if (url.pathname.startsWith("/internal/")) {
        this.#requirePeer(request, raw);
        const internal: Record<string, () => Promise<unknown>> = {
          "/internal/inventory": () => this.#ops.inventory(),
          "/internal/worth": async () => ({ worth: (await this.#netWorth(body["rpc"] === 2 ? this.#chain2 : this.#chain)).toString(), withdrawn: this.#breaker().withdrawn }),
          "/internal/breaker-trip": async () => {
            await this.#trip(false);
            return { tripped: true };
          },
          "/internal/public-pay": () => this.#ops.acceptPublicPay(body).catch(() => Promise.reject(new HttpError(400, "bad_request"))),
        };
        const handler = internal[url.pathname];
        if (!handler) throw new HttpError(404, "not_found");
        return reply(200, await handler());
      }
      const id = String(body["sessionId"] ?? "");
      const route: Record<string, () => Promise<unknown>> = {
        "/quote": () => this.#serial(id, () => this.#quote(body)),
        "/session": () => this.#serial(id, () => this.#openSession(body)),
        "/lock": () => this.#serial(id, () => this.#lock(body, this.#clientKey(request))),
        "/funded": () => this.#serial(id, async () => this.#fundedStatus(this.#session(id))),
        "/authorize": () => this.#serial(id, () => this.#authorize(body)),
        "/broadcast": () => this.#serial(id, () => this.#broadcast(body)),
      };
      const handler = route[url.pathname];
      if (!handler) throw new HttpError(404, "not_found");
      reply(200, await handler());
    } catch (error) {
      if (error instanceof HttpError) reply(error.status, { error: error.code });
      else {
        this.#config.log?.(`${new URL(request.url ?? "/", "http://mm").pathname}: ${describe(error)}`);
        reply(500, { error: "internal" });
      }
    }
  }

  #requireAdmin(request: IncomingMessage): void {
    const token = this.#config.adminToken;
    if (!token) throw new HttpError(503, "admin_disabled");
    const header = String(request.headers.authorization ?? "");
    const got = header.startsWith("Bearer ") ? header.slice(7) : String(request.headers["x-mm-admin"] ?? "");
    if (got.length !== token.length || !timingSafeEqual(Buffer.from(got), Buffer.from(token))) throw new HttpError(401, "unauthorized");
  }

  #requirePeer(request: IncomingMessage, raw: Buffer): void {
    const secret = this.#config.peerSecret;
    if (!secret) throw new HttpError(503, "peer_disabled");
    const got = String(request.headers["x-mm-peer"] ?? "");
    const expect = createHmac("sha256", secret).update(raw).digest("hex");
    if (got.length !== expect.length || !timingSafeEqual(Buffer.from(got), Buffer.from(expect))) throw new HttpError(401, "unauthorized");
  }

  /** GET /config: the public terms. */
  async #terms(): Promise<Terms> {
    const deadlines = this.#deadlines;
    return {
      role: this.#config.role,
      spreadBps: Number(this.#spread.per100k) / 10,
      minSpreadLamports: this.#spread.min.toString(),
      protocolFeeBps: EXIT_FEE_BPS,
      minMoveLamports: this.#limits.minMove.toString(),
      ...(await this.#publishedMax()),
      minPartPayoutLamports: this.#limits.minPartPayout.toString(),
      deadlines: { entryRefundSlots: deadlines.entryRefund.toString(), entryLateClaimSlots: deadlines.entryLateClaim.toString(), exitRefundSlots: deadlines.exitRefund.toString(), exitLateClaimSlots: deadlines.exitLateClaim.toString() },
    };
  }

  /** The maximum move /config publishes: also what the hourly cap leaves; 0 with reason "busy" when that is under the minimum. */
  async #publishedMax(): Promise<{ maxMoveLamports: string; reason?: "busy" }> {
    const most = await this.#maxMove();
    const left = (await this.#hourlyCap()) - this.#hourlyUsed();
    if (left < this.#limits.minMove) return { maxMoveLamports: "0", reason: "busy" };
    return { maxMoveLamports: (left < most ? left : most).toString() };
  }

  async #hourlyCap(): Promise<bigint> {
    return this.#config.maxHourly ?? 3n * (await this.#maxMove());
  }

  /**
   * Whether MM1 may merge notes now: no session holds funds, and no entry quote or session setup from within the hold
   * may still lock (so the notes a quote relies on stay). A session left in setup longer holds nothing.
   */
  #mergeIdle(): boolean {
    if (this.#store.open<Session>(IDLE).some((session) => session.state !== "session")) return false;
    const since = Date.now() - (this.#config.quoteHoldMs ?? QUOTE_HOLD_MS);
    return !this.#store.updatedSince<Session>(since).some((session) => session.side === "entry" && (session.state === "quoted" || session.state === "session"));
  }

  /** Lamports of the sessions started in the last hour; a quote not taken counts only for QUOTE_HOLD_MS. */
  #hourlyUsed(): bigint {
    const now = Date.now();
    const since = now - (this.#config.hourlyWindowMs ?? HOUR_MS);
    let used = 0n;
    for (const session of this.#store.updatedSince<Session>(since)) {
      if (session.startedAt === undefined || session.startedAt < since) continue;
      if (session.state === "quoted" && session.startedAt < now - (this.#config.quoteHoldMs ?? QUOTE_HOLD_MS)) continue;
      used += BigInt(session.side === "entry" ? session.quote.amount : session.quote.value);
    }
    return used;
  }

  /** GET /health: the role, whether the inventory covers a maximum move (no amounts), and the watcher's last round. */
  async #health(): Promise<Health> {
    if (!this.#inventory || Date.now() - this.#inventory.at > INVENTORY_TTL_MS) {
      this.#inventory = { at: Date.now(), value: this.#readInventory().catch(() => "low" as const) };
    }
    return { role: this.#config.role, inventory: await this.#inventory.value, lastWatch: this.#lastWatch, paused: this.#paused };
  }

  async #readInventory(): Promise<"enough" | "low"> {
    const need = await this.#maxMove();
    if (need < this.#limits.minMove) return "low";
    const held = await this.#ownInventory();
    if (this.#serves("exit") && held < need + SWEEP_FEE) return "low";
    if (this.#serves("entry") && held < need) return "low";
    return "enough";
  }

  #status(session: Session): Status {
    return {
      sessionId: session.id,
      side: session.side,
      state: session.state,
      quote: session.quote,
      ...(session.address ? { address: session.address } : {}),
      ...(session.opening ? { opening: session.opening } : {}),
      ...(session.funded ? { funded: { signature: session.funded.signature } } : {}),
      ...(session.claimSignature ? { claimSignature: session.claimSignature } : {}),
    };
  }

  async #quote(body: Record<string, unknown>): Promise<Quote> {
    const id = String(body["sessionId"] ?? "");
    if (!/^[0-9a-f]{64}$/.test(id)) throw new HttpError(400, "bad_session");
    const existing = this.#store.get<Session>(id);
    if (existing) return existing.quote;
    if (this.#paused) throw new HttpError(503, "paused");
    const side = body["side"];
    if (side !== "entry" && side !== "exit") throw new HttpError(400, "bad_side");
    if (!this.#serves(side)) throw new HttpError(400, "side_not_served");
    let amount: bigint;
    try {
      amount = BigInt(String(body["amount"] ?? "0"));
    } catch {
      throw new HttpError(400, "bad_amount");
    }
    const limits = this.#limits;
    if (side === "entry" ? amount < limits.minMove : exitAmounts(amount, this.#spread).payout < limits.minPartPayout) throw new HttpError(400, "amount_out_of_range");
    if (amount > (await this.#maxMove())) throw new HttpError(400, "over_move_cap");
    if (this.#store.inFlight(side, IDLE) + amount > (await this.#maxInFlight(side))) throw new HttpError(409, "over_in_flight_cap");
    if (this.#hourlyUsed() + amount > (await this.#hourlyCap())) throw new HttpError(409, "busy");
    const deadlines = this.#deadlines;
    const slot = await this.#chain.slot();
    const m = sc.randomShare();
    const rho = sc.randomShare();
    const pub = sc.sharePublic(m);
    const context = this.#config.misbehave?.badDleq ? fromHex(hex(sc.toBytes32(1n))) : fromHex(id);
    const common = {
      sessionId: id,
      side: side as Side,
      amount: amount.toString(),
      makerShareEd: hex(pub.ed),
      makerShareBj: hex(sc.packPoint(pub.bj)),
      makerKey: hex(sc.packPoint(sc.revealKey(rho))),
      proof: hex(sc.proveDleq(m, context)),
    };
    let quote: Quote;
    let code: string | undefined;
    if (side === "entry") {
      const { spread, value } = entryAmounts(amount, this.#spread);
      const auth = sc.newAuthCode();
      code = hex(sc.toBytes32(auth.code));
      quote = { ...common, spread: spread.toString(), value: value.toString(), refundSlot: (slot + deadlines.entryRefund).toString(), lateClaimSlot: (slot + deadlines.entryLateClaim).toString(), codeHash: hex(sc.toBytes32(auth.codeHash)) };
    } else {
      const { fee, spread, payout } = exitAmounts(amount, this.#spread);
      quote = { ...common, spread: spread.toString(), value: amount.toString(), fee: fee.toString(), payout: payout.toString(), refundSlot: (slot + deadlines.exitRefund).toString(), lateClaimSlot: (slot + deadlines.exitLateClaim).toString() };
    }
    this.#save({ id, side, state: "quoted", quote, m: m.toString(), rho: rho.toString(), startedAt: Date.now(), ...(code ? { code } : {}) });
    return quote;
  }

  async #openSession(body: Record<string, unknown>): Promise<{ sessionId: string; address: string }> {
    const session = this.#session(body["sessionId"]);
    if (session.address) return { sessionId: session.id, address: session.address };
    const field = (name: string) => fromHex(String(body[name] ?? ""));
    let user: { ed: { toBytes(): Uint8Array } };
    try {
      user = sc.acceptShare(field("userShareEd"), field("userShareBj"), field("proof"), fromHex(session.id));
      sc.validateBjPoint(field("userKey"));
    } catch {
      throw new HttpError(400, "bad_share");
    }
    session.user = { ed: String(body["userShareEd"]), bj: String(body["userShareBj"]), key: String(body["userKey"]), lockViewingSecret: String(body["lockViewingSecret"]) };
    session.address = sc.splitKeyAddress(user.ed.toBytes(), fromHex(session.quote.makerShareEd)).address;
    session.state = "session";
    this.#save(session);
    return { sessionId: session.id, address: session.address };
  }

  /** The lock's terms as this session's keys and quote make them. */
  #lockTerms(session: Session, codeHash: bigint, refundOwner: bigint): sc.LockTerms {
    const user = session.user!;
    const maker = { bj: sc.validateBjPoint(fromHex(session.quote.makerShareBj)), key: sc.revealKey(BigInt(session.rho)) };
    const theirs = { bj: sc.validateBjPoint(fromHex(user.bj)), key: sc.validateBjPoint(fromHex(user.key)) };
    const entry = session.side === "entry";
    return {
      claimantShare: entry ? theirs.bj : maker.bj,
      claimantKey: entry ? maker.key : theirs.key,
      refunderShare: entry ? maker.bj : theirs.bj,
      refunderKey: entry ? theirs.key : maker.key,
      codeHash,
      refundSlot: BigInt(session.quote.refundSlot),
      lateClaimSlot: BigInt(session.quote.lateClaimSlot),
      refundOwner,
      feeBps: entry ? 0 : EXIT_FEE_BPS,
    };
  }

  /** Whether a lock spend's reveal decrypts to the user's share: the user spent it, not this market maker. */
  async #spentByUser(session: Session, nullifier: Uint8Array): Promise<{ byUser: boolean; signature: string; u?: bigint }> {
    const signature = await this.#chain.spender(nullifier);
    if (!signature) throw new Error("the spend is not found yet");
    let reveal: Uint8Array;
    try {
      reveal = await this.#chain.reveal(signature);
    } catch (error) {
      if (error instanceof Error && error.message === "no reveal") return { byUser: false, signature };
      throw error;
    }
    try {
      return { byUser: true, signature, u: sc.decryptReveal(reveal, BigInt(session.rho), sc.validateBjPoint(fromHex(session.user!.bj))) };
    } catch {
      // Not a reveal of the user's share to this market maker: its own spend.
      return { byUser: false, signature };
    }
  }

  async #lock(body: Record<string, unknown>, clientKey: string | undefined): Promise<unknown> {
    const session = this.#session(body["sessionId"]);
    if (!session.user) throw new HttpError(409, "no_session_keys");
    return session.side === "entry" ? this.#entryLock(session, clientKey) : this.#exitLock(session, body["opening"] as Opening | undefined);
  }

  /** Behind the proxy: the salted hash of the forwarded client address (one unfunded entry lock per client). */
  #clientKey(request: IncomingMessage): string | undefined {
    if (!this.#config.trustProxy) return undefined;
    const client = this.#proxiedClient(request);
    return client ? createHash("sha256").update(`${this.#config.ipSalt}\nclient\n${rateKey(client)}`).digest("hex") : undefined;
  }

  /** Entry locks this market maker made that the user has not funded yet (state "locked"), other than `except`. */
  #unfunded(except: string): Session[] {
    return this.#store.open<Session>(DONE).filter((other) => other.side === "entry" && other.id !== except && other.state === "locked");
  }

  async #maxUnfunded(): Promise<bigint> {
    return this.#config.maxUnfunded ?? ((await this.#ownInventory()) * 20n) / 100n;
  }

  /** Entry: lock the quoted value for the user (once) and return the opening. */
  async #entryLock(session: Session, clientKey?: string): Promise<{ sessionId: string; opening: Opening }> {
    if (session.opening) return { sessionId: session.id, opening: session.opening };
    if (!session.pendingLock) {
      // The value committed before the user pays: one such lock per client, all of them under the unfunded cap.
      const unfunded = this.#unfunded(session.id);
      if (clientKey && unfunded.some((other) => other.clientKey === clientKey)) throw new HttpError(409, "one_unfunded_per_client");
      const exposure = unfunded.reduce((sum, other) => sum + BigInt(other.quote.value), 0n) + BigInt(session.quote.value);
      if (exposure > (await this.#maxUnfunded())) throw new HttpError(409, "over_unfunded_cap");
      if (clientKey) session.clientKey = clientKey;
      // A merge in flight finishes first: its notes are spent and its output not yet spendable.
      await this.#ops.run(async () => undefined);
      const issued = await this.#wallet!.issueVaultRequest();
      const misbehave = this.#config.misbehave ?? {};
      let terms = this.#lockTerms(session, BigInt(sc.fromBytes32(fromHex(session.quote.codeHash!))), sc.fromBytes32(decodeVaultPayee(issued.request).claim));
      if (misbehave.lockKeys) terms = { ...terms, claimantKey: sc.revealKey(sc.randomShare()) };
      if (misbehave.earlyLateClaim) terms = { ...terms, lateClaimSlot: terms.refundSlot + 1n };
      const value = BigInt(session.quote.value) - (misbehave.lockValue ? 1_000_000n : 0n);
      session.pendingLock = { terms: termsToJson(terms), value: value.toString(), request: issued.request };
      this.#save(session, false);
    }
    const pending = session.pendingLock;
    const misbehave = this.#config.misbehave ?? {};
    const terms = termsFromJson(pending.terms);
    const onChain = misbehave.lockChainTerms ? { ...terms, refundSlot: terms.refundSlot + 1n } : terms;
    const claim = sc.lockOwner(onChain);
    // The opening always names the lock's transaction: the client checks the lock in it alone.
    let signature = (await this.#chain.lockNote(fromHex(session.user!.lockViewingSecret), claim))?.signature ?? "";
    if (misbehave.lockFailedTx) {
      signature = await this.#failedTransaction();
    } else if (!signature) {
      const payee = encodeVaultRequest({ claim, viewingPublicKey: viewer(fromHex(session.user!.lockViewingSecret)).viewingPublicKey() });
      const prepared = await this.#wallet!.prepareVaultTransfer(payee, BigInt(pending.value) - (misbehave.lockChainValue ? 1_000_000n : 0n));
      signature = (await sendPreparedVault(this.#config.conn, prepared)).signature;
    }
    session.opening = { terms: pending.terms, value: pending.value, signature };
    session.ownRequest = pending.request;
    session.state = "locked";
    this.#save(session);
    this.#inventoryLamports = undefined;
    this.#pairLamports = undefined;
    return { sessionId: session.id, opening: session.opening };
  }

  /** Tests (lockFailedTx): a transfer of more than the fee payer holds, sent past preflight; lands failed. */
  async #failedTransaction(): Promise<string> {
    const rpc = this.#config.conn.client.solanaRpc;
    const payer = this.#config.feePayer;
    const { value: lifetime } = await rpc.getLatestBlockhash().send();
    const tooMuch = (await this.#chain.balance(payer.address)) * 2n;
    const signed = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (draft) => setTransactionMessageFeePayerSigner(payer, draft),
        (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
        (draft) => appendTransactionMessageInstructions([transferInstruction(payer, this.#config.sweepTo, tooMuch)], draft),
      ),
    );
    const signature: Signature = getSignatureFromTransaction(signed);
    await rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", skipPreflight: true }).send();
    for (let attempt = 0; attempt < 120; attempt++) {
      const [status] = (await rpc.getSignatureStatuses([signature]).send()).value;
      if (status?.confirmationStatus === "finalized") return signature;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("the failing transaction did not land");
  }

  /** Exit: check the user's lock (in the tree, this session's keys, W, T1, fee, value), then fund J'. */
  async #exitLock(session: Session, opening: Opening | undefined): Promise<{ sessionId: string; accepted: true; funded: boolean }> {
    if (!session.opening) {
      if (!opening?.terms) throw new HttpError(400, "no_opening");
      let offered: sc.LockTerms;
      try {
        offered = termsFromJson(opening.terms);
      } catch {
        throw new HttpError(400, "bad_lock");
      }
      const expected = this.#lockTerms(session, offered.codeHash, offered.refundOwner);
      if (!sameTerms(offered, expected) || BigInt(opening.value) !== BigInt(session.quote.value)) throw new HttpError(400, "bad_lock");
      const note = await this.#chain.lockNote(fromHex(session.user!.lockViewingSecret), sc.lockOwner(expected));
      if (!note || note.spent || note.amount !== BigInt(session.quote.value)) throw new HttpError(400, "lock_not_found");
      session.opening = { ...opening, terms: termsToJson(expected) };
      session.state = "locked";
      this.#save(session);
    }
    await this.#fund(session);
    return { sessionId: session.id, accepted: true, funded: Boolean(session.funded) };
  }

  /** Exit: J' gets the payout plus the sweep fee from the next hot wallet, once: the wallet is recorded first, and a J' that already holds it is not paid again. */
  async #fund(session: Session): Promise<void> {
    if (session.funded || this.#config.misbehave?.neverFund) return;
    // J' is paid only once the user's lock is finalized on both RPCs; until then the watcher retries.
    const lockTerms = termsFromJson(session.opening!.terms);
    const lock = await this.#chain.lockNote(fromHex(session.user!.lockViewingSecret), sc.lockOwner(lockTerms));
    if (!lock || lock.spent || !lock.signature || !(await this.#finalizedOnBoth(lock.signature))) return;
    const wallets = this.#config.hotWallets;
    const need = BigInt(session.quote.payout!) + SWEEP_FEE;
    if (!session.fundingWallet) {
      // In turn, skipping a wallet that cannot cover the payout and its fee.
      const first = this.#store.next("hot-wallet");
      let chosen = wallets[first % wallets.length]!;
      for (let step = 0; step < wallets.length; step++) {
        const candidate = wallets[(first + step) % wallets.length]!;
        if ((await this.#chain.balance(candidate.address)) >= need + SWEEP_FEE) {
          chosen = candidate;
          break;
        }
      }
      session.fundingWallet = chosen.address;
      this.#save(session, false);
    }
    const wallet = wallets.find((entry) => entry.address === session.fundingWallet);
    if (!wallet) throw new Error("the recorded hot wallet is no longer configured");
    const j = session.address as Address;
    const signature = (await this.#chain.balance(j)) >= need ? ((await this.#chain.lastSignature(j)) ?? "") : await this.#chain.transfer(wallet, j, need);
    session.funded = { signature, wallet: wallet.address };
    session.state = "funded";
    this.#save(session);
  }

  /** Whether `signature` succeeded and is finalized on both RPCs. */
  async #finalizedOnBoth(signature: string): Promise<boolean> {
    const check = async (chain: Chain) => {
      const [status] = (await chain.conn.client.solanaRpc.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send()).value;
      return status?.confirmationStatus === "finalized" && status.err === null;
    };
    try {
      const [one, two] = await Promise.all([check(this.#chain), check(this.#chain2)]);
      return one && two;
    } catch {
      return false;
    }
  }

  /** Inventory above the hot target goes to `to` (the owner); refused when nothing is above it. */
  async #sweepExcess(body: Record<string, unknown>): Promise<unknown> {
    const to = String(body["to"] ?? "");
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to)) throw new HttpError(400, "bad_address");
    const target = this.#config.hotTarget;
    if (target === undefined) throw new HttpError(409, "no_hot_target");
    this.#inventoryLamports = undefined;
    const held = await this.#ownInventory();
    if (held <= target) throw new HttpError(409, "nothing_above_target");
    const sent = await this.#ops.withdraw(to as Address, held - target, this.#config.treasury?.viewingPublicKey);
    this.#addWithdrawn(sent);
    this.#inventoryLamports = undefined;
    return { excess: (held - target).toString(), sent };
  }

  /** Open alerts, without addresses or amounts: a stuck watcher, a lagging or failing RPC, a low fee payer, sessions near a deadline. */
  async #readAlerts(): Promise<{ kind: string }[]> {
    const alerts: { kind: string; detail?: string }[] = [];
    if (this.#breaker().tripped) alerts.push({ kind: "breaker_tripped" });
    const stuckAfter = Math.max(10_000, 20 * (this.#config.pollMs ?? 1_000));
    if (this.#lastWatch === null || Date.now() - this.#lastWatch > stuckAfter) alerts.push({ kind: "watcher_stuck" });
    const slotOf = async (chain: Chain) => chain.slot().catch(() => undefined);
    const [one, two] = await Promise.all([slotOf(this.#chain), slotOf(this.#chain2)]);
    if (one === undefined || two === undefined) alerts.push({ kind: "rpc_unreachable", detail: one === undefined ? "rpc1" : "rpc2" });
    else if ((one > two ? one - two : two - one) > 150n) alerts.push({ kind: "rpc_lag", detail: one > two ? "rpc2" : "rpc1" });
    const fees = await this.#chain.balance(this.#config.feePayer.address).catch(() => undefined);
    if (fees !== undefined && fees < FEE_PAYER_LOW) alerts.push({ kind: "fee_payer_low" });
    if (one !== undefined) {
      const near = this.#store.open<Session>(DONE).filter((session) => session.side === "entry" && session.opening && BigInt(session.quote.lateClaimSlot) > 0n && one + NEAR_DEADLINE_SLOTS >= BigInt(session.quote.lateClaimSlot));
      if (near.length > 0) alerts.push({ kind: "session_near_deadline", detail: String(near.length) });
    }
    return alerts;
  }

  async #alertsNow(): Promise<{ alerts: { kind: string }[] }> {
    if (!this.#alerts || Date.now() - this.#alerts.at > 5_000) this.#alerts = { at: Date.now(), value: this.#readAlerts() };
    return { alerts: await this.#alerts.value };
  }

  #fundedStatus(session: Session): { sessionId: string; funded: boolean; signature?: string } {
    return { sessionId: session.id, funded: Boolean(session.funded), ...(session.funded ? { signature: session.funded.signature } : {}) };
  }

  /**
   * Exit: broadcast a user-signed J' → destination transfer. Accepts only a
   * transaction whose fee payer (spender) is this session's own J'.
   */
  async #broadcast(body: Record<string, unknown>): Promise<{ sessionId: string; signature: string }> {
    const session = this.#session(body["sessionId"]);
    if (session.side !== "exit") throw new HttpError(400, "bad_side");
    if (!session.address) throw new HttpError(409, "no_address");
    const raw = String(body["transaction"] ?? "");
    let signature: Signature;
    try {
      const bytes = Uint8Array.from(Buffer.from(raw, "base64"));
      const tx = getTransactionDecoder().decode(bytes);
      const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      const feePayer = compiled.staticAccounts[0];
      if (!feePayer || feePayer !== session.address) throw new HttpError(400, "bad_spender");
      const signatureBytes = tx.signatures[feePayer] as SignatureBytes | null | undefined;
      if (!signatureBytes) throw new HttpError(400, "bad_signature");
      const valid = await verifySignature(await getPublicKeyFromAddress(feePayer), signatureBytes, tx.messageBytes).catch(() => false);
      if (!valid) throw new HttpError(400, "bad_signature");
      signature = getSignatureFromTransaction(tx);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, "bad_transaction");
    }
    const rpc = this.#config.conn.client.solanaRpc;
    const [status] = (await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send()).value;
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
      return { sessionId: session.id, signature };
    }
    try {
      await rpc.sendTransaction(raw as Base64EncodedWireTransaction, { encoding: "base64" }).send();
    } catch (error) {
      const [again] = (await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send()).value;
      if (!(again?.confirmationStatus === "confirmed" || again?.confirmationStatus === "finalized")) throw error;
    }
    await this.#config.conn.client.confirmTransaction(signature);
    return { sessionId: session.id, signature };
  }

  async #authorize(body: Record<string, unknown>): Promise<unknown> {
    const session = this.#session(body["sessionId"]);
    if (session.side === "entry") {
      if (!session.opening || this.#config.misbehave?.withholdCode) throw new HttpError(409, "not_authorized");
      // A code already given out is given again: the lock spends once, and J may be swept by now.
      if (session.state === "authorized" || session.state === "swept") return { sessionId: session.id, code: session.code };
      const j = session.address as Address;
      // The code is the payout: J's funding must be finalized on both RPCs.
      if ((await this.#chain.balance(j, "finalized")) < BigInt(session.quote.amount) || (await this.#chain2.balance(j, "finalized")) < BigInt(session.quote.amount)) throw new HttpError(409, "not_funded");
      const source = await this.#chain.fundingSource(j);
      if (source && (await (this.#config.screening ?? allowAll).check(source)) === "deny") throw new HttpError(403, "denied");
      if (session.state === "locked") {
        session.state = "authorized";
        this.#save(session);
      }
      return { sessionId: session.id, code: session.code };
    }
    // Exit: the user's w, then the claim.
    if (session.claimSignature) return { sessionId: session.id, claimed: true, signature: session.claimSignature };
    if (!session.funded || !session.opening) throw new HttpError(409, "not_funded");
    const code = sc.fromBytes32(fromHex(String(body["code"] ?? "")));
    const terms = termsFromJson(session.opening.terms);
    if (sc.poseidon(code) !== terms.codeHash) throw new HttpError(400, "bad_code");
    const note = await this.#chain.lockNote(fromHex(session.user!.lockViewingSecret), sc.lockOwner(terms));
    if (!note) throw new HttpError(409, "lock_spent");
    if (note.spent) {
      const spent = await this.#spentByUser(session, note.nullifier);
      if (spent.byUser) throw new HttpError(409, "lock_spent");
      this.#claimed(session, spent.signature);
      return { sessionId: session.id, claimed: true, signature: session.claimSignature };
    }
    await this.#claimLock(session, note, { path: "claim", terms: vaultLockTerms(terms), share: sc.toBytes32(BigInt(session.m)), code: sc.toBytes32(code) });
    return { sessionId: session.id, claimed: true, signature: session.claimSignature };
  }

  /** Exit: spends the user's lock to this market maker (by the code, or late), the fee to the treasury; reveals m to the user either way. */
  async #claimLock(session: Session, note: FoundVaultUtxo, lock: VaultLockSpend): Promise<void> {
    if (!session.ownRequest) {
      session.ownRequest = (await this.#wallet!.issueVaultRequest()).request;
      this.#save(session, false);
    }
    const fee = BigInt(session.quote.fee!);
    const treasuryView = this.#config.treasury?.viewingPublicKey;
    const prepared = await this.#chain.spendLock(this.#config.feePayer, {
      sender: viewer(fromHex(session.user!.lockViewingSecret)),
      note,
      lock,
      request: decodeVaultPayee(session.ownRequest!),
      paymentAmount: note.amount - fee,
      change: {
        claim: await readTreasuryOwner(this.#config.conn, this.#config.vault),
        amount: fee,
        ...(treasuryView ? { viewingPublicKey: treasuryView } : {}),
      },
    });
    const signature = prepared.built.signature!;
    if (treasuryView && fee > 0n) {
      try {
        await recordFeeOpening(this.#store, this.#config.vault, prepared, signature, treasuryView);
      } catch (error) {
        this.#config.log?.(`fee ledger: ${describe(error)}`);
      }
    }
    this.#claimed(session, signature);
  }

  #claimed(session: Session, signature: string): void {
    session.claimSignature = signature;
    session.state = "claimed";
    this.#save(session);
  }

  // ---- watcher -----------------------------------------------------------------------------

  /** One pass over every open session: whatever a deadline or the chain allows now is done now. */
  async #settleDue(): Promise<void> {
    for (const session of this.#store.open<Session>(DONE)) {
      if (this.#stopped) break;
      if (!session.opening || !session.user) continue;
      try {
        await this.#serial(session.id, () => (session.side === "entry" ? this.#watchEntry(this.#session(session.id)) : this.#watchExit(this.#session(session.id))));
      } catch (error) {
        // Retried next round.
        this.#config.log?.(`watch ${session.side}: ${describe(error)}`);
      }
    }
  }

  async #watch(): Promise<void> {
    while (!this.#stopped) {
      const retention = this.#config.retentionMs ?? 7 * DAY_MS;
      this.#store.prune(IDLE, Date.now() - retention);
      const now = Date.now();
      for (const [key, hits] of this.#hits) if (!hits.some((at) => at > now - MINUTE_MS)) this.#hits.delete(key);
      await this.#settleDue();
      try {
        await this.#ops.tick();
      } catch (error) {
        this.#config.log?.(`ops: ${describe(error)}`);
      }
      this.#lastWatch = Date.now();
      if (this.#config.misbehave?.stopWatcher) return;
      await new Promise((resolve) => setTimeout(resolve, this.#config.pollMs ?? 1_000));
    }
  }

  // ---- circuit breaker ---------------------------------------------------------------------

  #breaker(): Breaker {
    return this.#store.state<Breaker>("breaker", { tripped: false, withdrawn: "0" });
  }

  #setBreaker(next: Breaker): void {
    this.#store.setState("breaker", next);
  }

  #addWithdrawn(sent: readonly { amount: string }[]): void {
    const total = sent.reduce((sum, row) => sum + BigInt(row.amount), 0n);
    const state = this.#breaker();
    this.#setBreaker({ ...state, withdrawn: (BigInt(state.withdrawn) + total).toString() });
  }

  /**
   * This market maker's net worth, public balances read through `chain`: its hot wallets, fee payer and
   * top-up / sweep wallet, its private balance, and what its open sessions can still bring in.
   */
  async #netWorth(chain: Chain): Promise<bigint> {
    const wallets = new Set<string>([this.#config.feePayer.address, this.#config.sweepTo, ...this.#config.hotWallets.map((wallet) => wallet.address), ...(this.#config.topUpWallet ? [this.#config.topUpWallet.address] : [])]);
    let worth = await this.#ops.privateBalance();
    for (const wallet of wallets) worth += await chain.balance(wallet as Address);
    for (const session of this.#store.open<Session>(DONE)) {
      if (session.opening && session.user) worth += await this.#receivable(session, chain);
    }
    return worth;
  }

  /**
   * What an open session can still bring in. Entry: its lock while unspent (refundable), then J once the user
   * claimed (swept next). Exit, once J' is funded: the lock less the fee while unspent (claimable or late-claimable),
   * then J' if the user refunded (recovered next).
   */
  async #receivable(session: Session, chain: Chain): Promise<bigint> {
    const note = await this.#chain.lockNote(fromHex(session.user!.lockViewingSecret), sc.lockOwner(termsFromJson(session.opening!.terms)));
    if (session.side === "entry") {
      if (!note) return 0n;
      return note.spent ? chain.balance(session.address as Address) : note.amount;
    }
    if (!session.funded) return 0n;
    if (note && !note.spent) return note.amount - BigInt(session.quote.fee ?? "0");
    return session.claimSignature ? 0n : chain.balance(session.address as Address);
  }

  /** The pair's net worth through RPC `rpc`, plus what the owner took out of either. */
  async #pairWorth(rpc: 1 | 2): Promise<bigint> {
    const own = (await this.#netWorth(rpc === 1 ? this.#chain : this.#chain2)) + BigInt(this.#breaker().withdrawn);
    const peer = await this.#ops.callPeer<{ worth: string; withdrawn: string }>("/internal/worth", { rpc });
    return own + (peer ? BigInt(peer.worth) + BigInt(peer.withdrawn) : 0n);
  }

  /**
   * One check: a drop of more than breakerDrop below the mark, on both RPCs, twice in a row trips the breaker.
   * The mark rises only to a worth seen on two checks in a row, so a balance counted twice for a moment cannot lift it.
   */
  async #checkBreaker(): Promise<void> {
    const state = this.#breaker();
    if (state.tripped) return;
    const now = await this.#pairWorth(1);
    const mark = state.mark === undefined ? now : BigInt(state.mark);
    const drop = this.#config.breakerDrop ?? BREAKER_DROP;
    if (mark - now > drop && mark - (await this.#pairWorth(2)) > drop) {
      this.#strikes += 1;
      if (this.#strikes >= 2) await this.#trip(true);
      return;
    }
    this.#strikes = 0;
    const seen = this.#lastWorth === undefined || now < this.#lastWorth ? now : this.#lastWorth;
    this.#lastWorth = now;
    if (state.mark === undefined || seen > mark) this.#setBreaker({ ...this.#breaker(), mark: (state.mark === undefined ? now : seen).toString() });
  }

  /** Stops quoting here (and, from this side's check, on the peer); open sessions still finish. Survives restarts until resume --ack-breaker. */
  async #trip(tellPeer: boolean): Promise<void> {
    const state = this.#breaker();
    this.#paused = true;
    if (!state.tripped) {
      this.#setBreaker({ ...state, tripped: true });
      this.#config.log?.("circuit breaker tripped: quoting stopped");
      this.#alertsCache();
      await this.#push("breaker_tripped");
    }
    if (tellPeer) await this.#ops.callPeer("/internal/breaker-trip", {}).catch((error: unknown) => this.#config.log?.(`breaker: the peer was not told: ${describe(error)}`));
  }

  #alertsCache(): void {
    this.#alerts = undefined;
  }

  /** POSTs one alert kind to the webhook once (no addresses, no amounts); nothing without a webhook. */
  async #push(kind: string): Promise<void> {
    const url = this.#config.alertWebhook;
    if (!url || this.#pushed.has(kind)) return;
    this.#pushed.add(kind);
    try {
      await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ service: "b2-mm", role: this.#config.role, alert: kind, at: new Date().toISOString() }), signal: AbortSignal.timeout(10_000) });
    } catch {
      // The webhook is best effort; its URL is never logged.
    }
  }

  async #breakerLoop(): Promise<void> {
    let next = 0;
    while (!this.#stopped) {
      if (Date.now() >= next || this.#breakerDue) {
        this.#breakerDue = false;
        next = Date.now() + (this.#config.breakerCheckMs ?? 30_000);
        try {
          await this.#checkBreaker();
        } catch (error) {
          this.#config.log?.(`breaker: ${describe(error)}`);
        }
        try {
          const { alerts } = await this.#alertsNow();
          const kinds = new Set(alerts.map((alert) => alert.kind));
          for (const kind of [...this.#pushed]) if (!kinds.has(kind)) this.#pushed.delete(kind);
          for (const kind of kinds) await this.#push(kind);
        } catch (error) {
          this.#config.log?.(`alerts: ${describe(error)}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  #idle(): boolean {
    return this.#store.open<Session>(IDLE).length === 0;
  }

  async #withdraw(body: Record<string, unknown>): Promise<unknown> {
    if (!this.#paused) throw new HttpError(409, "not_paused");
    if (!this.#idle()) throw new HttpError(409, "sessions_in_flight");
    const to = String(body["to"] ?? "");
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(to)) throw new HttpError(400, "bad_address");
    const all = body["all"] === true;
    let amount: bigint | undefined;
    if (!all) {
      try {
        amount = BigInt(String(body["amount"] ?? "0"));
      } catch {
        throw new HttpError(400, "bad_amount");
      }
      if (amount <= 0n) throw new HttpError(400, "bad_amount");
    }
    const sent = await this.#ops.withdraw(to as Address, amount, this.#config.treasury?.viewingPublicKey);
    this.#addWithdrawn(sent);
    return { sent };
  }

  /** Whether the session's sweep (or recovery) may run now; the first call draws its delay. */
  #sweepDue(session: Session): boolean {
    if (session.sweepAt === undefined) {
      const { min, max } = this.#config.sweepDelayMs ?? { min: 0, max: 0 };
      session.sweepAt = Date.now() + min + Math.floor(Math.random() * (Math.max(min, max) - min + 1));
      this.#save(session, false);
    }
    return Date.now() >= session.sweepAt;
  }

  /** Entry: sweep J once the user's claim reveals u; refund an unfunded or underfunded J after T1, before T2. */
  async #watchEntry(session: Session): Promise<void> {
    const terms = termsFromJson(session.opening!.terms);
    const note = await this.#chain.lockNote(fromHex(session.user!.lockViewingSecret), sc.lockOwner(terms));
    if (!note) return;
    const j = session.address as Address;
    if (note.spent) {
      const spent = await this.#spentByUser(session, note.nullifier);
      if (!spent.byUser) {
        // This market maker's own refund, its record lost to a restart.
        session.state = "refunded";
        this.#save(session);
        return;
      }
      if (!this.#sweepDue(session)) return;
      const swept = await this.#chain.sweep(sc.combineScalars(spent.u!, BigInt(session.m)), j, this.#config.sweepTo);
      if (swept) this.#ops.addCollected(this.#config.sweepTo, swept.amount);
      session.state = "swept";
      this.#save(session);
      return;
    }
    if (!session.ownRequest) return;
    const slot = await this.#chain.slot();
    if (slot < terms.refundSlot || slot >= terms.lateClaimSlot) return;
    if ((await this.#chain.balance(j, "finalized")) >= BigInt(session.quote.amount)) return;
    const request = decodeVaultPayee(session.ownRequest);
    await this.#chain.spendLock(this.#config.feePayer, {
      sender: viewer(fromHex(session.user!.lockViewingSecret)),
      note,
      lock: { path: "refund", terms: vaultLockTerms(terms), share: sc.toBytes32(BigInt(session.m)) },
      request,
      paymentAmount: note.amount,
      change: { claim: request.claim, amount: 0n },
    });
    session.state = "refunded";
    this.#save(session);
  }

  /** Exit, past T2 with no code: only a lock whose J' this market maker funded, that funding finalized on both RPCs. */
  async #lateClaimDue(session: Session, terms: sc.LockTerms): Promise<boolean> {
    if (terms.lateClaimSlot === 0n || !session.funded?.signature) return false;
    if ((await this.#chain.slot()) < terms.lateClaimSlot) return false;
    return this.#finalizedOnBoth(session.funded.signature);
  }

  /** Exit: fund a locked J' a restart left unfunded; if the user refunded instead of releasing w, its reveal gives u': recover J'. */
  async #watchExit(session: Session): Promise<void> {
    if (session.state === "locked" && !session.funded && !this.#config.misbehave?.neverFund) {
      await this.#fund(session);
      return;
    }
    const terms = termsFromJson(session.opening!.terms);
    const note = await this.#chain.lockNote(fromHex(session.user!.lockViewingSecret), sc.lockOwner(terms));
    if (note && !note.spent && !session.claimSignature && (await this.#lateClaimDue(session, terms))) {
      await this.#claimLock(session, note, { path: "lateClaim", terms: vaultLockTerms(terms), share: sc.toBytes32(BigInt(session.m)) });
      return;
    }
    if (!note?.spent || session.claimSignature) return;
    const spent = await this.#spentByUser(session, note.nullifier);
    if (!spent.byUser) {
      // This market maker's own claim, its record lost to a restart.
      this.#claimed(session, spent.signature);
      return;
    }
    if (session.funded) {
      if (!this.#sweepDue(session)) return;
      await this.#chain.sweep(sc.combineScalars(spent.u!, BigInt(session.m)), session.address as Address, session.funded.wallet as Address);
      session.state = "recovered";
    } else {
      session.state = "closed";
    }
    this.#save(session);
  }
}

export async function startMarketMaker(config: MarketMakerConfig): Promise<MarketMaker> {
  return new MarketMaker(config).start();
}
