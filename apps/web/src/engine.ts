import { address as toAddress, createKeyPairSignerFromPrivateKeyBytes, type Address, type KeyPairSigner } from "@solana/kit";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha512 } from "@noble/hashes/sha2.js";
import {
  B2Error,
  B2Keys,
  B2Wallet,
  MemoryStateStore,
  RelayClient,
  SOL,
  TOKEN_PROGRAM,
  checkGenesisHash,
  connect,
  generateMnemonic,
  isLoopbackUrl,
  mirrorFor,
  readFees,
  readVaultLimits,
  slip10Ed25519,
  type AssetName,
  type DecodedWebSnapshot,
  type B2Connection,
  type MirrorState,
  type TreeMirror,
  type WebSnapshotCore,
  type FeeRoute,
  type NetworkRequest,
  type VaultConfig,
  decodeVaultPayee,
} from "b2-core";
import { ChainStart, Meter } from "./chain-start.js";
import { CONFIG, INDEXER_URL, MAINNET, PROVER_URL } from "./config.js";
import { clear, destroy, get, put } from "./db.js";
import { createdSlot, forgetWalletRecords, readDevice, setCreatedSlot, setDerived, readKeystore, removePasswordRecord, setBackedUp, storedWallet, writeDevice, writeKeystore, type Secrets } from "./keystore.js";
import { mnemonicOfSeed, newMnemonic, parseSecret, privateKeyOf } from "./seed.js";
import { AppError, messageFor, toAppError } from "./messages.js";
import { PinError } from "./pins.js";
import { BusyRelay } from "./relay-busy.js";
import { FeedRejected, indexedDbFeedCache, loadFeed, type LoadedFeed } from "./feed-client.js";
import type { PoolProver } from "./pool-prover.js";
import { decodeInWorker } from "./snapshot.js";
import { loadSnapshotCore, prefetchScanParts, scanEventSource } from "./snapshot-v2.js";
import { EncryptedStateStore } from "./state-store.js";
import { IndexedDbTransactionCache } from "./tx-cache.js";
import { loadVaultKeys, vaultArtifacts } from "./vault-prover.js";
import { MoveRunner, type MoveProgressEvent } from "./move-runner.js";
import { DepositRunner, type DepositView } from "./deposit-runner.js";
import { limitedFetch } from "./rpc-limit.js";

/**
 * What the renderer is told while long work runs: the desktop engine's
 * events, and the web app's own: a sync's progress (`percent`, `etaSeconds`),
 * a failed snapshot import's offer of a full replay (`replaySeconds`), and
 * the proving keys' preparation (`keys`).
 */
export type EngineEvent =
  | {
      readonly type: "sync";
      readonly phase: "syncing" | "synced" | "failed";
      readonly transactions?: number;
      readonly fetched?: number;
      readonly rebuilt?: boolean;
      readonly message?: string;
      readonly code?: string;
      readonly percent?: number;
      readonly etaSeconds?: number | null;
      readonly replaySeconds?: number;
    }
  | {
      readonly type: "operation";
      readonly operation: string;
      readonly phase: "building" | "proving" | "submitting" | "confirmed" | "pending" | "failed";
      readonly signature?: string;
      readonly message?: string;
      /** A confirmed operation's proving times: the vault proof and the pool proof, in ms. */
      readonly proveMs?: { readonly program: number; readonly pool: number };
    }
  | { readonly type: "rpc"; readonly state: "up" | "down"; readonly message?: string }
  | { readonly type: "lock"; readonly locked: boolean }
  | { readonly type: "keys"; readonly phase: "loading" | "ready" | "failed"; readonly percent: number; readonly message?: string; readonly ready?: readonly string[] }
  | { readonly type: "assets"; readonly assets: readonly { asset: string; symbol: string; decimals: number }[] }
  | MoveProgressEvent
  | { readonly type: "deposits"; readonly deposits: DepositView[] };

/** A pinned file that did not match (named), or that could not be downloaded after its retries (`unreachable`). */
function pinFailure(error: PinError, unreachable: string): AppError {
  return error.reason === "mismatch" ? new AppError("PIN_MISMATCH", `${error.label} is not the file this version of B2 expects. It was not used.`) : new AppError(unreachable, messageFor(unreachable));
}

/** The first sync's share of each stage when it starts from the snapshot. */
const STAGES = { download: [0, 45], decode: [45, 60], import: [60, 65], "catch-up": [65, 95] } as const;
type Stage = keyof typeof STAGES;

type Operation = "shield" | "send" | "unshield";
/** What the first sync imports: the version 2 tree state, or the version 1 snapshot decoded. */
type PreparedSnapshot = { readonly v2: WebSnapshotCore } | { readonly v1: DecodedWebSnapshot };
/** A shield's keys: its circuit and the pool's one-input key; loaded before the others. */
const SHIELD_KEYS = { circuits: ["shield"], pool: ["transfer_confidential_1_2"] } as const;
const HARDENED = 0x8000_0000;

/** The desktop's public account: BIP39 seed, then SLIP-0010 at m/44'/501'/0'/1'. */
async function publicAccountSigner(mnemonic: string): Promise<KeyPairSigner> {
  const seed = pbkdf2(sha512, new TextEncoder().encode(mnemonic.normalize("NFKD")), new TextEncoder().encode("mnemonic"), { c: 2048, dkLen: 64 });
  const secret = slip10Ed25519(seed, [44 + HARDENED, 501 + HARDENED, HARDENED, 1 + HARDENED]);
  seed.fill(0);
  try {
    return await createKeyPairSignerFromPrivateKeyBytes(secret);
  } finally {
    secret.fill(0);
  }
}

/** Every request to an RPC goes through its origin's limiter (rpc-limit.ts). */
const rpcFetch = (url: string): typeof fetch => limitedFetch(url, CONFIG.rpcIntervalMs);

function parseAmount(text: string): bigint {
  if (!/^\d+$/.test(text.trim())) throw new AppError("AMOUNT_INVALID", messageFor("AMOUNT_INVALID"));
  return BigInt(text.trim());
}

/**
 * The desktop engine's calls, in a Web Worker: keys and state encrypted in
 * IndexedDB, both proofs made here, fees through the relay (send, unshield)
 * or the public account (shield, self-rescue).
 */
export class Engine {
  readonly #emit: (event: EngineEvent) => void;
  readonly #pool: PoolProver;
  /** The relay: the only origin the engine fetches from itself (the RPC goes through b2-core). */
  readonly #relayFetch: typeof fetch;
  #chain: ChainStart<PreparedSnapshot>;
  /** The vault helper, compiled once: the engine's instance and the snapshot worker's. */
  readonly #helper: WebAssembly.Module;
  readonly #feedCache = indexedDbFeedCache();
  /** The delta feed, loading from the preload on: the feed, none (no manifest for this snapshot), or why it was set aside. */
  #feedLoad: Promise<{ loaded?: LoadedFeed; rejected?: string; startedAt: number; endedAt: number }> | undefined;
  /**
   * How the first sync in this browser went: transactions from the snapshot,
   * the feed and the RPC, the feed's chunks, and when each step ended (ms
   * since the epoch, so a page can line them up with its own clock).
   */
  #restore: Record<string, unknown> | undefined;
  /** The mirror's roots after the last sync, in hex. */
  #roots: { utxo: string; nullifier: string } | undefined;
  readonly #marks: Record<string, number> = {};
  /** The snapshot's last reported stage, shown at once when a sync starts during a preload. */
  #chainStage: { stage: Stage; fraction: number } | undefined;
  /** The current sync's stage and how it is shown; undefined while no sync runs. */
  #progress: { stage: Stage; fromSnapshot: boolean; meter: Meter; at: number } | undefined;
  #keys: Promise<void> | undefined;
  #shieldKeys: Promise<void> | undefined;
  /** Why the version 2 snapshot was not used in this session, if it was not. */
  #v2Refused: string | undefined;
  #keysState: { phase: "loading" | "ready" | "failed"; percent: number; message?: string; ready?: readonly Operation[] } | undefined;
  #conn: B2Connection | undefined;
  #exitConn: Promise<B2Connection> | undefined;
  #wallet: B2Wallet | undefined;
  #walletKeys: B2Keys | undefined;
  #public: KeyPairSigner | undefined;
  #store: EncryptedStateStore | undefined;
  /** A password wallet just unlocked: its secrets, until the user removes the password or keeps it. */
  #upgrade: Secrets | undefined;
  #busy: string | undefined;
  #syncing: Promise<void> | undefined;
  #rpcDown = false;
  #retry: ReturnType<typeof setInterval> | undefined;
  #lastSync: { at: number; transactions: number } | undefined;
  readonly #move: MoveRunner;
  /** The chain data in IndexedDB: one cache, so the wallet and Send privately share one tree mirror. */
  readonly #txCache = new IndexedDbTransactionCache();
  /** Send privately's pool state: loaded, or loading. */
  #poolLoaded = false;
  #poolLoad: Promise<void> | undefined;

  constructor(emit: (event: EngineEvent) => void, pool: PoolProver, helper: WebAssembly.Module) {
    this.#emit = emit;
    this.#pool = pool;
    this.#helper = helper;
    this.#chain = this.#chainStart();
    const relay = new URL(CONFIG.relayUrl).origin;
    this.#relayFetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).origin !== relay) return Promise.reject(new B2Error("NETWORK_EGRESS_BLOCKED", "network", "refusing a request to an origin the app does not use"));
      return fetch(input, init);
    };
    this.#move = new MoveRunner(() => this.#connect(), () => this.#connectExit(), () => this.#vaultConfig(), () => this.prepare(), emit, this.#relayFetch, { loaded: () => this.#poolLoaded, ready: () => this.#poolState() });
    this.#deposits = new DepositRunner({
      connect: () => this.#connect(),
      vault: () => this.#vaultConfig(),
      relayFetch: this.#relayFetch,
      pool: { loaded: () => this.#poolLoaded, ready: () => this.#poolState() },
      load: async () => this.#store?.loadDeposits(),
      save: async (text) => void (await this.#store?.saveDeposits(text)),
      emit: (deposits) => this.#emit({ type: "deposits", deposits }),
    });
  }

  readonly #deposits: DepositRunner;

  /** The build's RPC: the web app has no RPC setting (its CSP allows only the build's origins). */
  get #rpcUrl(): string {
    return CONFIG.defaultRpcUrl;
  }

  async start(): Promise<void> {
    this.#emit({ type: "assets", assets: [{ asset: "SOL", symbol: "SOL", decimals: 9 }] });
    await this.probeRpc();
  }

  /** One getHealth to the RPC; a failure shows the RPC as down and keeps retrying. */
  async probeRpc(): Promise<boolean> {
    const up = await rpcFetch(this.#rpcUrl)(this.#rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }) }).then((response) => response.ok, () => false);
    this.#markRpc(up, up ? undefined : messageFor("RPC_UNAVAILABLE"));
    return up;
  }

  async status() {
    const stored = await storedWallet().catch(() => undefined);
    const move = CONFIG.sendPrivately ? await this.#move.peek() : null;
    return {
      network: CONFIG.network,
      rpcRequired: false,
      wallet: stored !== undefined,
      kind: stored?.kind ?? null,
      backedUp: stored?.backedUp ?? false,
      derived: stored?.derived ?? false,
      unlocked: this.#wallet !== undefined,
      address: stored?.address ?? null,
      rpcUrl: "",
      rpc: this.#rpcDown ? ("down" as const) : ("up" as const),
      rpcMessage: this.#rpcDown ? messageFor("RPC_UNAVAILABLE") : null,
      sponsor: null,
      lastSync: this.#lastSync ?? null,
      busy: this.#busy ?? null,
      pending: this.#wallet?.pendingTransactions() ?? [],
      prover: "up" as const,
      poolProver: { threads: this.#pool.threads, crossOriginIsolated: (self as { crossOriginIsolated?: boolean }).crossOriginIsolated === true },
      keys: this.#keysState ?? null,
      restore: this.#restore ?? null,
      roots: this.#roots ?? null,
      sendPrivately: CONFIG.sendPrivately,
      privateDeposit: Boolean(CONFIG.entryMm),
      movePool: this.#poolLoaded ? ("ready" as const) : this.#poolLoad ? ("loading" as const) : ("idle" as const),
      moveLimits: CONFIG.moveLimits,
      move,
    };
  }

  /**
   * The first sync in this browser: the release snapshot's tree state
   * (version 2: the built trees, no replay) when this build has it, checked
   * against the tree account, else (or when it is refused) the version 1
   * snapshot as before. A browser whose stored tree state is at or after the
   * snapshot imports nothing: the feed and the RPC carry it from where it
   * stopped (`skipped`). Never replaced by a replay unless the user chooses it.
   */
  #chainStart(): ChainStart<PreparedSnapshot> {
    return new ChainStart<PreparedSnapshot>({
      needed: () => this.#snapshotNeeded(),
      download: async (onProgress, onDecode) => {
        if (CONFIG.snapshotV2) {
          try {
            const core = await loadSnapshotCore((loaded, total) => {
              this.#marks["downloadStart"] ??= Date.now();
              onProgress(loaded, total);
            });
            this.#marks["downloadEnd"] = this.#marks["decodeEnd"] = Date.now();
            onDecode();
            return { v2: core };
          } catch (error) {
            this.#v2Refused = error instanceof Error ? error.message : String(error);
          }
        }
        return { v1: await this.#downloadV1(onProgress, onDecode) };
      },
      importSnapshot: async (prepared) => {
        if ("v2" in prepared) {
          if (await this.#importV2(prepared.v2)) return;
          return this.#importV1(await this.#downloadV1(() => undefined, () => undefined));
        }
        return this.#importV1(prepared.v1);
      },
      skipped: () => this.#catchUp(),
      progress: (stage, fraction) => {
        this.#chainStage = { stage, fraction };
        this.#report(stage, fraction);
      },
    });
  }

  /** The tree mirror the wallet and Send privately share, with the version 2 scan data as its event source and the snapshot as its way back from a bad stored state. */
  #mirror(conn: B2Connection): TreeMirror {
    const mirror = mirrorFor(conn, this.#vaultConfig().artifacts, this.#txCache);
    if (mirror.recover === undefined) {
      mirror.eventSource = scanEventSource();
      if (CONFIG.snapshotV2) mirror.recover = () => this.#recover();
    }
    return mirror;
  }

  async #snapshotNeeded(): Promise<boolean> {
    if (!CONFIG.snapshot) return false;
    const stored = await this.#txCache.loadMirrorState().catch(() => undefined);
    if (!stored) return true;
    if (CONFIG.snapshotV2 && stored.listing.length >= CONFIG.snapshotV2.listed) return false;
    return (await get<string>("meta", "snapshotImported")) !== CONFIG.snapshot.sha256;
  }

  /** Version 1: downloaded and decoded in its own worker (its trees rebuilt there). */
  #downloadV1(onProgress: (loaded: number, total: number) => void, onDecode: () => void): Promise<DecodedWebSnapshot> {
    return decodeInWorker(
      this.#helper,
      (loaded, total) => {
        this.#marks["downloadStart"] ??= Date.now();
        onProgress(loaded, total);
      },
      () => {
        this.#marks["downloadEnd"] = Date.now();
        onDecode();
      },
    ).then(
      (decoded) => {
        this.#marks["decodeEnd"] = Date.now();
        return decoded;
      },
      (error: unknown) => {
        throw error instanceof PinError ? pinFailure(error, "SNAPSHOT_UNAVAILABLE") : new AppError("SNAPSHOT_REJECTED", `${messageFor("SNAPSHOT_REJECTED")} (${error instanceof Error ? error.message : String(error)})`);
      },
    );
  }

  #restoreRecord(version: 1 | 2, imported: { fromSnapshot: number; feed?: { applied: number } | { rejected: string }; state?: MirrorState; timings?: unknown }, feed: { loaded?: LoadedFeed; rejected?: string; startedAt: number; endedAt: number }): void {
    const rejected = feed.rejected ?? (imported.feed && "rejected" in imported.feed ? imported.feed.rejected : undefined);
    this.#restore = {
      version,
      ...(this.#v2Refused ? { v2Refused: this.#v2Refused } : {}),
      fromSnapshot: imported.fromSnapshot,
      fromFeed: imported.feed && "applied" in imported.feed ? imported.feed.applied : 0,
      fromRpc: imported.state?.fetched ?? 0,
      feed: feed.loaded ? { chunks: feed.loaded.chunks, downloaded: feed.loaded.downloaded, transactions: feed.loaded.feed.listing.length, ...(rejected ? { rejected } : {}) } : rejected ? { rejected } : null,
      marks: { ...this.#marks, feedStart: feed.startedAt, feedEnd: feed.endedAt, importEnd: Date.now() },
      timings: imported.timings ?? null,
    };
  }

  /** Version 2 into the shared mirror; false when it is refused (the caller falls back to version 1). */
  async #importV2(core: WebSnapshotCore): Promise<boolean> {
    const mirror = this.#mirror(await this.#connect());
    const feed = await this.#loadFeed();
    this.#feedLoad = undefined;
    const imported = await mirror.importStateSnapshot(core, feed.loaded ? { feed: feed.loaded.feed } : {});
    if (!imported.accepted) {
      this.#v2Refused = imported.rejection?.message ?? "refused";
      return false;
    }
    if (feed.loaded && imported.feed && "rejected" in imported.feed) await this.#feedCache.remove(feed.loaded.sha256s).catch(() => undefined);
    this.#restoreRecord(2, imported, feed);
    await put("meta", "snapshotImported", CONFIG.snapshot!.sha256);
    return true;
  }

  async #importV1(snapshot: DecodedWebSnapshot): Promise<void> {
    // Into the wallet when one is open, else into the tree mirror it will use (Send privately needs no wallet).
    const target = this.#wallet ?? this.#mirror(await this.#connect());
    const feed = await this.#loadFeed();
    this.#feedLoad = undefined;
    const imported = await target.importWebSnapshot(snapshot, feed.loaded ? { feed: feed.loaded.feed } : {});
    if (!imported.accepted) throw new AppError("SNAPSHOT_REJECTED", `${messageFor("SNAPSHOT_REJECTED")} (${imported.rejection?.message ?? "rejected"})`);
    // A feed whose chunks match their sha256 but not the chain: none of them is kept for a later restore.
    if (feed.loaded && imported.feed && "rejected" in imported.feed) await this.#feedCache.remove(feed.loaded.sha256s).catch(() => undefined);
    this.#restoreRecord(1, imported, feed);
    await put("meta", "snapshotImported", CONFIG.snapshot!.sha256);
  }

  /** A returning visit: the feed's chunks after the stored position (new ones downloaded, the rest from this browser), then the RPC. */
  async #catchUp(): Promise<void> {
    if (!CONFIG.snapshot || !CONFIG.snapshotV2) return;
    const feed = await this.#loadFeed();
    this.#feedLoad = undefined;
    if (!feed.loaded) return;
    const applied = await this.#mirror(await this.#connect()).catchUpFromFeed(feed.loaded.feed, CONFIG.snapshotV2.listed).catch(() => 0);
    this.#restore = { version: "stored", fromFeed: applied, feed: { chunks: feed.loaded.chunks, downloaded: feed.loaded.downloaded, transactions: feed.loaded.feed.listing.length } };
  }

  /** The stored tree state disagreed with the chain: the snapshot again (version 2, else 1), never a replay of every transaction. */
  async #recover(): Promise<MirrorState | undefined> {
    const mirror = this.#mirror(await this.#connect());
    const feed = await this.#loadFeed();
    this.#feedLoad = undefined;
    const options = feed.loaded ? { feed: feed.loaded.feed } : {};
    if (CONFIG.snapshotV2) {
      const core = await loadSnapshotCore().catch(() => undefined);
      const imported = core ? await mirror.importStateSnapshot(core, options) : undefined;
      if (imported?.accepted) {
        this.#restore = { version: 2, recovered: true, fromSnapshot: imported.fromSnapshot };
        return imported.state;
      }
    }
    if (!CONFIG.snapshot) return undefined;
    const decoded = await this.#downloadV1(() => undefined, () => undefined).catch(() => undefined);
    const imported = decoded ? await mirror.importWebSnapshot(decoded, options) : undefined;
    if (!imported?.accepted) return undefined;
    this.#restore = { version: 1, recovered: true, fromSnapshot: imported.fromSnapshot };
    return imported.state;
  }

  /**
   * Send privately's pool state, as Restore loads it: the release snapshot
   * and the delta feed (each checked as for a restore), then the RPC's last
   * minutes. Started when the screen opens; only the moves' tree reads wait
   * for it. A failure is tried again by the next call.
   */
  #poolState(): Promise<void> {
    if (this.#poolLoaded) return Promise.resolve();
    this.#poolLoad ??= (async () => {
      await this.#chain.ensure();
      // The tree state only: events are read when a move needs them (the version 2 scan data, or raw records).
      await this.#mirror(await this.#connect()).sync();
      this.#poolLoaded = true;
    })().finally(() => {
      this.#poolLoad = undefined;
    });
    return this.#poolLoad;
  }

  /** When the screen opens: the pool state loads and the exit side connects, neither on the click's path. */
  #warmPool(): void {
    if (!CONFIG.sendPrivately && !CONFIG.entryMm) return;
    void this.#poolState().catch(() => undefined);
    if (CONFIG.sendPrivately) void this.#connectExit().catch(() => undefined);
  }

  /**
   * The user opened Create, Restore or Unlock: the snapshot downloads and
   * decodes, and the feed downloads, while they type. `everything` (Restore):
   * the scan parts too, which a wallet without a creation slot reads in full.
   */
  preload(everything = false): void {
    this.#marks["preload"] ??= Date.now();
    this.#chain.preload();
    if (!this.#chain.ready) {
      void this.#loadFeed();
      if (everything) prefetchScanParts();
    }
  }

  /** The delta feed after the release snapshot, once per import; set aside (never thrown) when a chunk is not the manifest's. */
  #loadFeed(): Promise<{ loaded?: LoadedFeed; rejected?: string; startedAt: number; endedAt: number }> {
    this.#feedLoad ??= (async () => {
      const startedAt = Date.now();
      if (!CONFIG.snapshot) return { startedAt, endedAt: startedAt };
      try {
        const loaded = await loadFeed(CONFIG.snapshot.sha256, this.#feedCache);
        return { ...(loaded ? { loaded } : {}), startedAt, endedAt: Date.now() };
      } catch (error) {
        return { rejected: error instanceof FeedRejected ? error.message : "the feed could not be read", startedAt, endedAt: Date.now() };
      }
    })();
    return this.#feedLoad;
  }

  /** A sync's progress as a percentage of the whole and the time left in its stage. */
  #report(stage: Stage, fraction: number, expectedSeconds?: number): void {
    const progress = this.#progress;
    if (!progress) return;
    if (progress.stage !== stage) {
      progress.stage = stage;
      progress.meter.reset();
    }
    if (stage !== "catch-up") progress.fromSnapshot = true;
    const [from, to] = progress.fromSnapshot ? STAGES[stage] : [0, 95];
    const etaSeconds = progress.meter.eta(fraction, expectedSeconds);
    const now = Date.now();
    if (now - progress.at < 250 && fraction < 1) return;
    progress.at = now;
    this.#emit({ type: "sync", phase: "syncing", percent: Math.min(99, Math.floor(from + (to - from) * fraction)), etaSeconds: stage === "download" && etaSeconds !== null ? etaSeconds + 10 : etaSeconds });
  }

  /** Seconds to fetch `count` transactions at the build's RPC rate. */
  #fetchSeconds(count: number): number {
    return (count * Math.max(CONFIG.rpcIntervalMs, 50)) / 1000;
  }

  /**
   * Downloads the vault circuits' keys and the pool prover's runtime and keys
   * (each checked), with `keys` events: a shield's first (`ready: ["shield"]`
   * once they are in), then the rest (`phase: "ready"`). Started when the
   * wallet opens; each operation waits only for its own.
   */
  prepare(): Promise<void> {
    this.#keys ??= (async () => {
      await this.#prepareShield();
      await Promise.all([loadVaultKeys(() => undefined), this.#pool.prepare(() => undefined)]);
      this.#keysState = { phase: "ready", percent: 100 };
      this.#emit({ type: "keys", ...this.#keysState });
    })().catch((error: unknown) => {
      this.#keys = undefined;
      throw this.#keysFailed(error);
    });
    return this.#keys;
  }

  #prepareShield(): Promise<void> {
    this.#shieldKeys ??= (async () => {
      if (!this.#keysState) {
        this.#keysState = { phase: "loading", percent: 0 };
        this.#emit({ type: "keys", ...this.#keysState });
      }
      await Promise.all([loadVaultKeys(() => undefined, SHIELD_KEYS.circuits), this.#pool.prepare(() => undefined, SHIELD_KEYS.pool)]);
      if (this.#keysState?.phase !== "ready") {
        this.#keysState = { phase: "loading", percent: 50, ready: ["shield"] };
        this.#emit({ type: "keys", ...this.#keysState });
      }
    })().catch((error: unknown) => {
      this.#shieldKeys = undefined;
      throw this.#keysFailed(error);
    });
    return this.#shieldKeys;
  }

  #keysFailed(error: unknown): AppError {
    const mapped = error instanceof AppError ? error : error instanceof PinError ? pinFailure(error, "KEYS_UNAVAILABLE") : new AppError("KEYS_UNAVAILABLE", messageFor("KEYS_UNAVAILABLE"));
    this.#keysState = { phase: "failed", percent: this.#keysState?.percent ?? 0, message: mapped.message };
    this.#emit({ type: "keys", ...this.#keysState });
    return mapped;
  }

  /** After a failed snapshot import, the user's choice: sync from the chain's first transaction. */
  chooseReplay(): void {
    this.#chain.chooseReplay();
    void this.sync();
  }

  /** A wallet read waits for the snapshot import; after a failed one it is refused until a sync succeeds. */
  async #synced(): Promise<B2Wallet> {
    const wallet = this.#need();
    if (this.#chain.failed) throw new AppError("SYNCING", messageFor("SYNCING"));
    await this.#chain.ensure();
    return wallet;
  }

  #onRequest = (request: NetworkRequest) => {
    if (!this.#busy) return;
    let method = "";
    try {
      method = (JSON.parse(request.body) as { method?: string }).method ?? "";
    } catch {
      // not JSON-RPC
    }
    if (request.url.startsWith(PROVER_URL)) this.#emit({ type: "operation", operation: this.#busy, phase: "proving" });
    else if (method === "sendTransaction") this.#emit({ type: "operation", operation: this.#busy, phase: "submitting" });
  };

  async #connect(): Promise<B2Connection> {
    if (this.#conn) return this.#conn;
    if (MAINNET) await this.#checkGenesis(this.#rpcUrl);
    const origin = new URL(this.#rpcUrl).origin;
    this.#conn = await connect({
      endpoints: { solanaRpcUrl: this.#rpcUrl, indexerUrl: INDEXER_URL, proverUrl: PROVER_URL },
      onRequest: this.#onRequest,
      proverFetch: this.#pool.fetch(),
      fetch: rpcFetch(this.#rpcUrl),
      ...(isLoopbackUrl(this.#rpcUrl) ? {} : { allowOrigins: [origin] }),
    });
    return this.#conn;
  }

  /** Send privately's exit side: its own RPC, never asked about J or its funder. */
  #connectExit(): Promise<B2Connection> {
    const url = CONFIG.exitRpcUrl;
    if (!url) return Promise.reject(new AppError("MOVE_BUSY", messageFor("MOVE_BUSY")));
    this.#exitConn ??= (async () => {
      if (MAINNET) await this.#checkGenesis(url);
      return connect({
        endpoints: { solanaRpcUrl: url, indexerUrl: INDEXER_URL, proverUrl: PROVER_URL },
        proverFetch: this.#pool.fetch(),
        fetch: rpcFetch(url),
        // One tree for both sides: the pool state loaded once, its public catch-up over the entry RPC.
        mirrorOf: await this.#connect(),
        ...(isLoopbackUrl(url) ? {} : { allowOrigins: [new URL(url).origin] }),
      });
    })();
    this.#exitConn.catch(() => (this.#exitConn = undefined));
    return this.#exitConn;
  }

  async #checkGenesis(url: string): Promise<void> {
    await checkGenesisHash(url, CONFIG.genesisHash ?? "", rpcFetch(url)).catch((error: unknown) => {
      throw error instanceof B2Error && error.code === "WRONG_NETWORK" ? new AppError("WRONG_NETWORK", messageFor("WRONG_NETWORK")) : toAppError(error);
    });
  }

  #vaultConfig(): VaultConfig {
    const artifacts = vaultArtifacts(() => {
      if (this.#busy) this.#emit({ type: "operation", operation: this.#busy, phase: "proving" });
    });
    return { programId: toAddress(CONFIG.vaultProgramId), ...(CONFIG.vaultState ? { stateAccount: toAddress(CONFIG.vaultState) } : {}), universal: CONFIG.vaultUniversal, artifacts, transactionCache: this.#txCache };
  }

  /** Fee payer: the public account for a shield (and Unshield's self-rescue), the relay for send and unshield. */
  async #fee(operation: Operation, selfRescue = false): Promise<FeeRoute> {
    if (operation === "shield" || selfRescue) return { sponsor: this.#public! };
    const relay = new BusyRelay(new RelayClient(CONFIG.relayUrl, this.#relayFetch));
    return { relay, feePayer: (await relay.info()).feePayer };
  }

  /**
   * Opens the wallet and starts the first sync. Nothing reads the wallet
   * before the release snapshot is in (`#synced`): a read would otherwise
   * start a full replay from the chain.
   */
  async #open(mnemonic: string, stateKey: Uint8Array, fresh = false): Promise<void> {
    const conn = await this.#connect();
    this.#mirror(conn);
    this.#store = new EncryptedStateStore(stateKey);
    this.#walletKeys = await B2Keys.fromMnemonic(mnemonic);
    this.#public = await publicAccountSigner(mnemonic);
    const created = await createdSlot();
    const wallet = await B2Wallet.open({ mnemonic, connection: conn, store: this.#store, vault: this.#vaultConfig(), transactionCache: this.#txCache, ...(created !== undefined && CONFIG.snapshotV2 ? { creationSlot: created } : {}) });
    wallet.treeMirror.onFetchProgress = (fetched, missing) => {
      if (missing > 0) this.#report("catch-up", fetched / missing, this.#fetchSeconds(missing - fetched));
    };
    this.#wallet = wallet;
    this.#emit({ type: "lock", locked: false });
    void this.sync();
    if (CONFIG.entryMm) {
      // The deposit seed: from the mnemonic under its own tag, in memory only; zeroed on lock.
      const material = new TextEncoder().encode(`B2 private deposit seed v1\n${mnemonic}`);
      const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
      material.fill(0);
      const request = decodeVaultPayee(await wallet.address());
      void this.#deposits.open({
        seed,
        request,
        fresh,
        credited: async (signature) => {
          if (this.#wallet !== wallet) return false;
          await this.sync();
          return (await wallet.vaultUtxos()).some((note) => note.signature === signature && note.amount > 0n);
        },
      });
    }
    // The keys download beside the first sync: a shield's first.
    void this.prepare().catch(() => undefined);
  }

  #need(): B2Wallet {
    if (!this.#wallet) throw new AppError("LOCKED", messageFor("LOCKED"));
    return this.#wallet;
  }

  async create(password: string): Promise<{ phrase: string; address: string }> {
    if (await storedWallet()) throw new AppError("WALLET_EXISTS", messageFor("WALLET_EXISTS"));
    if (password.length < 8) throw new AppError("PASSWORD_TOO_SHORT", messageFor("PASSWORD_TOO_SHORT"));
    const mnemonic = generateMnemonic();
    return { phrase: mnemonic, address: await this.#storeNew(mnemonic, password, true) };
  }

  async restore(phrase: string, password: string): Promise<{ address: string }> {
    if (await storedWallet()) throw new AppError("WALLET_EXISTS", messageFor("WALLET_EXISTS"));
    if (password.length < 8) throw new AppError("PASSWORD_TOO_SHORT", messageFor("PASSWORD_TOO_SHORT"));
    return { address: await this.#storeNew(phrase.trim().split(/\s+/).join(" "), password, false) };
  }

  /** Encrypts a new wallet record and opens the wallet. */
  async #storeNew(mnemonic: string, password: string, fresh = false): Promise<string> {
    const keys = await B2Keys.fromMnemonic(mnemonic).catch((error: unknown) => {
      throw toAppError(error);
    });
    keys.destroy();
    const stateKey = crypto.getRandomValues(new Uint8Array(32));
    await this.#open(mnemonic, stateKey, fresh);
    const address = await this.#wallet!.address();
    await writeKeystore(password, { mnemonic, stateKey }, address);
    stateKey.fill(0);
    return address;
  }

  async unlock(password: string): Promise<{ address: string }> {
    if (this.#wallet) return { address: await this.#wallet.address() };
    const secrets = await readKeystore(password);
    await this.#open(secrets.mnemonic, secrets.stateKey);
    this.#upgrade = secrets;
    return { address: await this.#wallet!.address() };
  }

  /** One tap: a new 24-word wallet, kept under the device key, open at once; its creation slot is kept so nothing before it is ever scanned. */
  async createDevice(): Promise<{ address: string }> {
    if (await storedWallet()) throw new AppError("WALLET_EXISTS", messageFor("WALLET_EXISTS"));
    const slot = await (await this.#connect()).client.solanaRpc.getSlot({ commitment: "confirmed" }).send().catch((error: unknown) => {
      throw this.#fail(error);
    });
    return { address: await this.#storeDevice(newMnemonic(), BigInt(slot), false, true) };
  }

  /** A private key string or a recovery phrase (told apart by shape), kept under the device key. */
  async importWallet(secret: string): Promise<{ address: string }> {
    if (await storedWallet()) throw new AppError("WALLET_EXISTS", messageFor("WALLET_EXISTS"));
    const parsed = parseSecret(secret);
    if (!("mnemonic" in parsed)) throw new AppError("SECRET_INVALID", parsed.message ?? "Enter a private key or a recovery phrase.");
    return { address: await this.#storeDevice(parsed.mnemonic, undefined, false, false) };
  }

  /** A seed derived elsewhere (Continue with a wallet): kept as any other device wallet. */
  async importSeed(seed: Uint8Array): Promise<{ address: string }> {
    if (await storedWallet()) throw new AppError("WALLET_EXISTS", messageFor("WALLET_EXISTS"));
    let mnemonic: string;
    try {
      mnemonic = mnemonicOfSeed(seed);
    } catch {
      throw new AppError("SECRET_INVALID", "That seed is not valid.");
    } finally {
      seed.fill(0);
    }
    return { address: await this.#storeDevice(mnemonic, undefined, true, false) };
  }

  /** `creationSlot` only for a wallet created here: an imported one has none and scans everything. */
  async #storeDevice(mnemonic: string, creationSlot?: bigint, derived = false, fresh = false): Promise<string> {
    const keys = await B2Keys.fromMnemonic(mnemonic).catch((error: unknown) => {
      throw toAppError(error);
    });
    keys.destroy();
    await setCreatedSlot(creationSlot);
    await setDerived(derived);
    const stateKey = crypto.getRandomValues(new Uint8Array(32));
    try {
      await this.#open(mnemonic, stateKey, fresh);
      const address = await this.#wallet!.address();
      await writeDevice({ mnemonic, stateKey }, address);
      return address;
    } finally {
      stateKey.fill(0);
    }
  }

  /** The device wallet, opened without a prompt; a password wallet needs `unlock`. */
  async openWallet(): Promise<{ address: string }> {
    if (this.#wallet) return { address: await this.#wallet.address() };
    const stored = await storedWallet();
    if (!stored) throw new AppError("NO_WALLET", "There is no wallet on this device.");
    if (stored.kind !== "device") throw new AppError("LOCKED", messageFor("LOCKED"));
    const secrets = await readDevice();
    try {
      await this.#open(secrets.mnemonic, secrets.stateKey);
    } finally {
      secrets.stateKey.fill(0);
    }
    return { address: await this.#wallet!.address() };
  }

  /** The device wallet's private key string and recovery phrase, for the backup sheet. */
  async backupSecrets(): Promise<{ privateKey: string; phrase: string }> {
    const stored = await storedWallet();
    if (stored?.kind !== "device") throw new AppError("NO_WALLET", "Only a wallet kept on this device has a backup here.");
    const secrets = await readDevice();
    secrets.stateKey.fill(0);
    return { privateKey: privateKeyOf(secrets.mnemonic), phrase: secrets.mnemonic };
  }

  async setBackedUp(): Promise<null> {
    await setBackedUp();
    return null;
  }

  /** The password wallet just unlocked becomes a device wallet: same seed, no password from now on. */
  async removePassword(): Promise<{ address: string }> {
    const secrets = this.#upgrade;
    if (!secrets || !this.#wallet) throw new AppError("LOCKED", messageFor("LOCKED"));
    const address = await this.#wallet.address();
    await writeDevice(secrets, address);
    await setBackedUp();
    await removePasswordRecord();
    this.#forgetUpgrade();
    return { address };
  }

  async keepPassword(): Promise<null> {
    this.#forgetUpgrade();
    return null;
  }

  /**
   * A password wallet whose password is forgotten: its private key or phrase,
   * if it is this wallet's, replaces the password with the device key. The
   * synced state was sealed under the old record's state key; it is dropped
   * and rebuilt by the next sync.
   */
  async replacePassword(secret: string): Promise<{ address: string }> {
    const stored = await storedWallet();
    if (stored?.kind !== "password") throw new AppError("NO_WALLET", messageFor("NO_WALLET"));
    const parsed = parseSecret(secret);
    if (!("mnemonic" in parsed)) throw new AppError("SECRET_INVALID", parsed.message ?? "Enter a private key or a recovery phrase.");
    const probe = await B2Wallet.open({ mnemonic: parsed.mnemonic, connection: await this.#connect(), store: new MemoryStateStore(), vault: this.#vaultConfig(), transactionCache: this.#txCache });
    let address: string;
    try {
      address = await probe.address();
    } finally {
      probe.destroy();
    }
    if (address !== stored.address) throw new AppError("WRONG_WALLET", "That key belongs to another wallet, not this one.");
    await this.lock();
    await clear("state");
    await this.#storeDevice(parsed.mnemonic);
    await removePasswordRecord();
    await setBackedUp();
    return { address };
  }

  /** "Use a different wallet": the locked wallet's records and state go; a stored Send privately transfer and the chain data stay. */
  async forgetWallet(): Promise<null> {
    await this.lock();
    await forgetWalletRecords();
    await clear("state");
    return null;
  }

  #forgetUpgrade(): void {
    this.#upgrade?.stateKey.fill(0);
    this.#upgrade = undefined;
  }

  /** Clears the seed, the keys and the state key from memory. */
  async lock(): Promise<void> {
    this.#lastSync = undefined;
    this.#deposits.close();
    this.#forgetUpgrade();
    await this.#wallet?.flush().catch(() => undefined);
    this.#wallet?.destroy();
    this.#walletKeys?.destroy();
    this.#store?.close();
    this.#wallet = undefined;
    this.#walletKeys = undefined;
    this.#public = undefined;
    this.#store = undefined;
    this.#emit({ type: "lock", locked: true });
  }

  /** Locks, then deletes the keystore, the encrypted state and the cached chain data from this browser. */
  async removeWallet(): Promise<null> {
    await this.lock();
    this.#conn = undefined;
    this.#exitConn = undefined;
    this.#poolLoaded = false;
    await destroy();
    this.#chain = this.#chainStart();
    this.#restore = undefined;
    this.#roots = undefined;
    this.#feedLoad = undefined;
    for (const key of Object.keys(this.#marks)) delete this.#marks[key];
    return null;
  }

  async address(): Promise<string> {
    return this.#need().address();
  }

  /** The public account: its SOL and token balances. */
  async publicAccount(): Promise<{ address: string; balances: { asset: string; amount: string }[] }> {
    this.#need();
    if (this.#busy === "send" || this.#busy === "unshield") throw new AppError("PUBLIC_READ_PAUSED", messageFor("PUBLIC_READ_PAUSED"));
    const conn = await this.#connect();
    const owner = this.#public!.address;
    try {
      const rpc = conn.client.solanaRpc;
      const lamports = (await rpc.getBalance(owner, { commitment: "confirmed" }).send()).value;
      const tokens = (await rpc.getTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM }, { encoding: "jsonParsed", commitment: "confirmed" }).send()).value;
      const balances = [{ asset: SOL as string, amount: lamports.toString() }];
      for (const account of tokens) {
        const info = (account.account.data as unknown as { parsed: { info: { mint: string; tokenAmount: { amount: string } } } }).parsed.info;
        balances.push({ asset: info.mint, amount: info.tokenAmount.amount });
      }
      this.#markRpc(true);
      return { address: owner, balances };
    } catch (error) {
      throw this.#fail(error);
    }
  }

  /** Before this session's first sync completes: the balances as of the last one (none for a new wallet), at once. */
  async balances(): Promise<{ asset: string; amount: string }[]> {
    const wallet = this.#need();
    if (!this.#lastSync) return wallet.knownBalances().map((entry) => ({ asset: entry.asset, amount: entry.amount.toString() }));
    try {
      return (await (await this.#synced()).balances()).map((entry) => ({ asset: entry.asset, amount: entry.amount.toString() }));
    } catch (error) {
      throw this.#fail(error);
    }
  }

  async history(): Promise<{ direction: string; asset: string; amount: string; signature: string; counterparty: string | null; state: string }[]> {
    const wallet = await this.#synced();
    try {
      const deposits = this.#deposits.claimSignatures();
      const entries = (await wallet.history()).map((entry) => ({
        direction: entry.direction === "received" && deposits.has(entry.signature as string) ? "deposit" : (entry.direction as string),
        asset: entry.asset as string,
        amount: entry.amount.toString(),
        signature: entry.signature as string,
        counterparty: (entry.counterparty as string | undefined) ?? null,
        state: "confirmed",
      }));
      const known = new Set(entries.map((entry) => entry.signature));
      for (const signature of wallet.pendingTransactions()) if (!known.has(signature)) entries.push({ direction: "sent", asset: "", amount: "", signature, counterparty: null, state: "pending" });
      return entries;
    } catch (error) {
      throw this.#fail(error);
    }
  }

  #markRpc(up: boolean, message?: string): void {
    if (up === !this.#rpcDown) return;
    this.#rpcDown = !up;
    this.#emit({ type: "rpc", state: up ? "up" : "down", ...(message ? { message } : {}) });
    if (!up && !this.#retry) {
      this.#retry = setInterval(() => {
        if (this.#wallet) void this.sync();
        else void this.probeRpc();
      }, 2000);
    }
    if (up && this.#retry) {
      clearInterval(this.#retry);
      this.#retry = undefined;
    }
  }

  #fail(error: unknown): AppError {
    const mapped = toAppError(error);
    if (mapped.code === "RPC_UNAVAILABLE") this.#markRpc(false, mapped.message);
    return mapped;
  }

  /**
   * Syncs the mirror and the wallet; one at a time. Pending spends resolve
   * here. The first sync in this browser imports the release snapshot first;
   * if that fails, the sync fails with the reason and an estimate of a full
   * replay, which starts only through `chooseReplay`.
   */
  sync(): Promise<void> {
    this.#syncing ??= (async () => {
      const wallet = this.#wallet;
      if (!wallet) return;
      this.#progress = { stage: "catch-up", fromSnapshot: false, meter: new Meter(), at: 0 };
      this.#emit({ type: "sync", phase: "syncing", ...(this.#lastSync ? { transactions: this.#lastSync.transactions } : {}) });
      if (!this.#chain.ready && this.#chainStage) this.#report(this.#chainStage.stage, this.#chainStage.fraction);
      try {
        const { mirror } = await this.#chain.sync(() => wallet.syncAll());
        this.#poolLoaded = true;
        this.#lastSync = { at: Date.now(), transactions: mirror.counts.transactions };
        this.#roots = { utxo: [...mirror.utxo.mirrorRoot].map((byte) => byte.toString(16).padStart(2, "0")).join(""), nullifier: [...mirror.nullifier.mirrorRoot].map((byte) => byte.toString(16).padStart(2, "0")).join("") };
        if (this.#restore && this.#restore["syncedAt"] === undefined) this.#restore["syncedAt"] = Date.now();
        this.#markRpc(true);
        this.#emit({ type: "sync", phase: "synced", transactions: mirror.counts.transactions, fetched: mirror.fetched, ...(mirror.rebuilt ? { rebuilt: true, message: "Incremental state disagreed with the chain; rebuilt from a full replay." } : {}) });
      } catch (error) {
        const mapped = this.#fail(error);
        const replaySeconds = this.#chain.failed && CONFIG.snapshot ? Math.round(this.#fetchSeconds(CONFIG.snapshot.transactions)) : undefined;
        this.#emit({ type: "sync", phase: "failed", message: mapped.message, code: mapped.code, ...(replaySeconds !== undefined ? { replaySeconds } : {}) });
      } finally {
        this.#progress = undefined;
      }
    })().finally(() => {
      this.#syncing = undefined;
    });
    return this.#syncing;
  }

  async #operation<T>(name: string, run: (wallet: B2Wallet) => Promise<T & { signature: string; built?: { programProveMs: number; sppProveMs: number } }>): Promise<{ signature: string; state: "confirmed" }> {
    const wallet = await this.#synced();
    if (this.#busy) throw new AppError("BUSY", messageFor("BUSY"));
    await (name === "shield" ? this.#prepareShield() : this.prepare());
    if (this.#busy) throw new AppError("BUSY", messageFor("BUSY"));
    this.#busy = name;
    this.#emit({ type: "operation", operation: name, phase: "building" });
    try {
      const sent = await run(wallet);
      const proveMs = sent.built ? { proveMs: { program: sent.built.programProveMs, pool: sent.built.sppProveMs } } : {};
      this.#emit({ type: "operation", operation: name, phase: "confirmed", signature: sent.signature, ...proveMs });
      return { signature: sent.signature, state: "confirmed" };
    } catch (error) {
      const mapped = this.#fail(error);
      if (mapped.code === "CONFIRM_UNKNOWN") {
        this.#emit({ type: "operation", operation: name, phase: "pending", ...(mapped.signature ? { signature: mapped.signature } : {}), message: mapped.message });
        throw mapped;
      }
      this.#emit({ type: "operation", operation: name, phase: "failed", message: mapped.message });
      throw mapped;
    } finally {
      this.#busy = undefined;
      void this.sync();
    }
  }

  shield(input: { asset: string; amount: string }) {
    return this.#operation("shield", async (wallet) => {
      const fee = await this.#fee("shield");
      return wallet.shield({ from: this.#public!, asset: input.asset as AssetName, amount: parseAmount(input.amount), ...("sponsor" in fee ? { sponsor: fee.sponsor, payFeeFromSource: true } : {}) });
    });
  }

  send(input: { to: string; asset: string; amount: string }) {
    return this.#operation("send", async (wallet) => wallet.send({ to: input.to, asset: input.asset as AssetName, amount: parseAmount(input.amount), fee: await this.#fee("send") }));
  }

  /** `selfRescue`: the fee is paid from the public account, not through the relay. */
  unshield(input: { to: string; asset: string; amount: string; selfRescue?: boolean }) {
    return this.#operation("unshield", async (wallet) => {
      let to: Address;
      try {
        to = toAddress(input.to);
      } catch {
        throw new AppError("ADDRESS_INVALID", messageFor("ADDRESS_INVALID"));
      }
      return wallet.unshield({ to, asset: input.asset as AssetName, amount: parseAmount(input.amount), fee: await this.#fee("unshield", input.selfRescue === true) });
    });
  }

  /**
   * The fees the review shows, read now: the network fee and the pool's fee
   * of one transaction (paid from the public account for a shield, by the
   * relay for a send or an unshield), and what the relay charges the user
   * (nothing: its answer names no fee).
   */
  async fees(): Promise<{ networkFee: string; poolFee: string; relayFee: string; relay: boolean; maxShieldLamports?: string; maxTotalLamports?: string }> {
    this.#need();
    const conn = await this.#connect();
    try {
      const [{ networkFee, poolFee }, relay, limits] = await Promise.all([
        readFees(conn, this.#public!.address),
        new RelayClient(CONFIG.relayUrl, this.#relayFetch).info().then(() => true, () => false),
        readVaultLimits(conn, this.#vaultConfig()).catch(() => undefined),
      ]);
      return {
        networkFee: networkFee.toString(),
        poolFee: poolFee.toString(),
        relayFee: "0",
        relay,
        ...(limits ? { maxShieldLamports: limits.maxShieldLamports.toString(), maxTotalLamports: limits.maxTotalLamports.toString() } : {}),
      };
    } catch (error) {
      throw this.#fail(error);
    }
  }

  /** Settings: the web app has no RPC of the user's own (`customRpc: false`; the renderer hides that field). */
  async settings(): Promise<{ rpcUrl: string; customRpc: false; sponsor: null; indexerUrl: string; network: string }> {
    return { rpcUrl: "", customRpc: false, sponsor: null, indexerUrl: "not used: the app reads the chain through the RPC", network: CONFIG.network };
  }

  moveQuote(arg: { amount: string; destination: string; level: "fast" | "standard" | "maximum" }) {
    this.#warmPool();
    return this.#move.quote(arg.amount, arg.destination, arg.level);
  }
  /** The screen opened (it reads the rates first): the pool state starts loading. */
  moveRates() {
    this.#warmPool();
    return this.#move.rates();
  }
  moveStart(arg: { amount: string; destination: string; level: "fast" | "standard" | "maximum" }) {
    this.#warmPool();
    return this.#move.start(arg.amount, arg.destination, arg.level);
  }
  moveResume(arg?: { code?: string }) {
    this.#warmPool();
    return this.#move.resume(arg?.code);
  }
  movePay() {
    return this.#move.pay();
  }
  moveAdvance(arg: { ms: number }) {
    return this.#move.advance(arg.ms);
  }
  moveConfirmRefund(arg: { address: string }) {
    return this.#move.confirmRefund(arg.address);
  }
  moveState() {
    return this.#move.view();
  }
  depositQuote(arg: { amount?: string }) {
    this.#need();
    this.#warmPool();
    return this.#deposits.quote(String(arg?.amount ?? ""));
  }
  depositStart(arg: { amount?: string }) {
    this.#need();
    this.#warmPool();
    return this.#deposits.start(String(arg?.amount ?? ""));
  }
  depositList() {
    return this.#deposits.views();
  }
  depositConfirmRefund(arg: { index: number; address: string }) {
    return this.#deposits.confirmRefund(arg.index, arg.address);
  }
  depositPay() {
    return this.#deposits.pay();
  }
}
