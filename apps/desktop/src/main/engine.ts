import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decode } from "cborg";
import { address as toAddress, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, type Address, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha512 } from "@noble/hashes/sha2.js";
import {
  B2Error,
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  FileTransactionCache,
  RelayClient,
  SOL,
  TOKEN_PROGRAM,
  checkGenesisHash,
  connect,
  generateMnemonic,
  isLoopbackUrl,
  slip10Ed25519,
  type B2Connection,
  type FeeRoute,
  type NetworkRequest,
  type AssetName,
  type VaultConfig,
} from "b2-core";
import { KEYSTORE_FILE, KeystoreError, keystoreAddress, readKeystore, writeKeystore } from "./keystore.js";
import { BUILD_NETWORK, LOCALNET_ONLY, downloadSnapshot, guardedFetch, rpcUrlAllowed, sponsorRoute, type NetworkConfig, type Operation } from "./network.js";
import { MAX_RESTARTS, PoolProver, RESTART_WINDOW_MS, type ProverState } from "./prover.js";
import { EncryptedStateStore } from "./state-store.js";

export { sponsorRoute } from "./network.js";

/** Where the app's binaries and data live. */
export interface EnginePaths {
  readonly userData: string;
  readonly vaultProver: string;
  readonly zkDir: string;
  readonly poolProver: string;
  readonly poolKeys: string;
  /** A Solana keypair file (JSON array of 64 bytes) of the localnet fee sponsor; from the environment or test config. */
  readonly sponsorFile: string | undefined;
  /** b2-core's `connect` takes an indexer endpoint; the app never sends it a request. */
  readonly indexerUrl: string;
  readonly defaultRpcUrl: string;
}

/** What the renderer is told while long work runs. */
export type EngineEvent =
  | { readonly type: "sync"; readonly phase: "syncing" | "synced" | "failed"; readonly transactions?: number; readonly fetched?: number; readonly rebuilt?: boolean; readonly message?: string }
  | { readonly type: "operation"; readonly operation: string; readonly phase: "building" | "proving" | "submitting" | "confirmed" | "pending" | "failed"; readonly signature?: string; readonly message?: string }
  | { readonly type: "rpc"; readonly state: "up" | "down"; readonly message?: string }
  | { readonly type: "prover"; readonly state: ProverState; readonly code?: string; readonly message?: string }
  | { readonly type: "lock"; readonly locked: boolean };

/** An error the renderer can show: a stable code and a short message. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly signature?: string,
  ) {
    super(message);
  }
}

const MESSAGES: Record<string, string> = {
  LOCKED: "The wallet is locked. Unlock it first.",
  WRONG_PASSWORD: "That password is not right.",
  NO_WALLET: "There is no wallet on this computer yet.",
  WALLET_EXISTS: "A wallet already exists on this computer.",
  PASSWORD_TOO_SHORT: "Use a password of at least 8 characters.",
  MNEMONIC_INVALID: "That recovery phrase is not valid.",
  NETWORK_EGRESS_BLOCKED: "Only an RPC address on this computer (127.0.0.1) is allowed.",
  RPC_UNAVAILABLE: "Cannot reach the Solana RPC. Check that it is running; the app keeps trying.",
  PROVER_UNAVAILABLE: "The prover stopped while making a proof. Nothing was sent; your funds are unchanged. Try again.",
  PROVER_STOPPED: `The prover stopped more than ${MAX_RESTARTS} times in ${RESTART_WINDOW_MS / 1000} seconds and was not started again. Your funds are unchanged. Try again to start it.`,
  PROVE_FAILED: "A proof could not be made. Nothing was sent; your funds are unchanged.",
  VAULT_HELPER_FAILED: "A proof could not be made. Nothing was sent; your funds are unchanged.",
  INSUFFICIENT_FUNDS: "Not enough funds for that amount.",
  AMOUNT_INVALID: "Enter an amount greater than zero.",
  CONFIRM_UNKNOWN: "Sent, but not confirmed yet. It shows as pending and resolves on the next sync.",
  SPEND_PENDING: "Some of these funds are in a transaction that is still pending. Sync first.",
  SEND_FAILED: "The transaction failed on chain. Your funds are unchanged.",
  SPONSOR_REQUIRED: "No fee sponsor is configured.",
  REQUEST_MISSING_PREFIX: "That is not a b2: address.",
  REQUEST_BAD_CHECKSUM: "That address has a typo (bad checksum).",
  REQUEST_BAD_ENCODING: "That is not a valid address.",
  ASSET_UNSUPPORTED: "That asset is not supported.",
  TOKEN_PROGRAM_UNSUPPORTED: "That token program is not supported.",
  MIRROR_MISMATCH: "The RPC returned data that does not match the chain. Nothing was sent.",
  BUSY: "Another operation is running.",
  PUBLIC_READ_PAUSED: "Public balances are not read while a private send is in progress.",
  RPC_REQUIRED: "Enter your RPC address first.",
  RPC_URL_INVALID: "Enter an RPC address that starts with https://.",
  WRONG_NETWORK: "That RPC is not Solana mainnet. Nothing was saved.",
  VAULT_NOT_DEPLOYED: "This build has no vault program yet.",
  RELAY_BAD_TX: "The fee relay refused this transaction. Nothing was sent.",
  RELAY_NOT_ALLOWED: "The fee relay does not pay for this. Nothing was sent.",
  RELAY_TOO_EXPENSIVE: "Too expensive for the fee relay. Pay the fee from your public account.",
  RELAY_RATE_LIMITED: "The fee relay is busy. Try again in a minute.",
  RELAY_BUDGET_EXHAUSTED: "The fee relay's budget is used up. Pay the fee from your public account.",
  RELAY_SEND_FAILED: "The fee relay could not send it. Your funds are unchanged.",
  RELAY_UNAVAILABLE: "Cannot reach the fee relay. Try again, or pay the fee yourself.",
  RELAY_BAD_SIGNATURE: "The fee relay's answer did not match. Check History before trying again.",
  SNAPSHOT_HASH_MISMATCH: "The downloaded snapshot is not the expected one. It was not used.",
  CAP_DEPOSIT: "This deposit is above the current per-deposit limit.",
  CAP_TOTAL: "The pool limit has been reached. Try a smaller amount later.",
  CAP_ASSET: "The beta takes only SOL.",
  OUTDATED_CLIENT: "This version of B2 is out of date. Reload the page or update the app.",
};

/** The vault program's cap errors (`mainnet-beta`), by custom error code. */
const CAP_ERRORS: Record<number, string> = { 9011: "CAP_DEPOSIT", 9012: "CAP_TOTAL", 9013: "CAP_ASSET" };
/** The program's `OutdatedClient`: a transaction in the layout before its last upgrade. */
const OUTDATED_CLIENT = 9018;

export function messageFor(code: string): string {
  return MESSAGES[code] ?? "Something went wrong.";
}

/** Maps any failure to an AppError with a short message; no secret is ever in it. */
export function toAppError(error: unknown, proverDied = false): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof KeystoreError) return new AppError(error.code, messageFor(error.code));
  if (error instanceof B2Error) {
    const signature = typeof error.details?.["signature"] === "string" ? (error.details["signature"] as string) : undefined;
    const custom = /"Custom":"?(\d+)/.exec(JSON.stringify(error.details?.["err"] ?? null))?.[1];
    if (custom && Number(custom) === OUTDATED_CLIENT) return new AppError("OUTDATED_CLIENT", messageFor("OUTDATED_CLIENT"), signature);
    const cap = error.code === "SEND_FAILED" && custom ? CAP_ERRORS[Number(custom)] : undefined;
    if (cap) return new AppError(cap, messageFor(cap), signature);
    if (proverDied && (error.code === "PROVE_FAILED" || error.code === "BUILD_FAILED" || error.code === "VAULT_HELPER_FAILED")) return new AppError("PROVER_UNAVAILABLE", messageFor("PROVER_UNAVAILABLE"));
    if (/fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(`${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`) && !proverDied) return new AppError("RPC_UNAVAILABLE", messageFor("RPC_UNAVAILABLE"));
    return new AppError(error.code, messageFor(error.code), signature);
  }
  const text = String((error as { message?: unknown })?.message ?? error);
  if (proverDied) return new AppError("PROVER_UNAVAILABLE", messageFor("PROVER_UNAVAILABLE"));
  if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(text)) return new AppError("RPC_UNAVAILABLE", messageFor("RPC_UNAVAILABLE"));
  return new AppError("UNKNOWN", messageFor("UNKNOWN"));
}

/** Test recorders (B2_TEST_RECORD=1): every request the engine makes, kept in memory for Playwright. */
export interface TestRecord {
  readonly net: { url: string; method: string; body: string; at: number }[];
  readonly ipc: { channel: string; direction: "request" | "answer" | "event"; payload: string; at: number }[];
}

const amountText = (value: bigint) => value.toString();

const HARDENED = 0x8000_0000;
/**
 * The public account's derivation path: account 0, change 1. The main key is
 * m/44'/501'/0'/0' and the one-time keys m/44'/501'/i'/0', so this path can
 * collide with neither. b2-core keeps the main key out of every vault
 * transaction; this key is the one that holds public funds and signs shields.
 */
export const PUBLIC_ACCOUNT_PATH = "m/44'/501'/0'/1'";

/** The public account's signer: BIP39 seed (PBKDF2-HMAC-SHA512), then SLIP-0010 at PUBLIC_ACCOUNT_PATH. */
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

export class Engine {
  readonly #paths: EnginePaths;
  readonly #emit: (event: EngineEvent) => void;
  readonly #record: TestRecord | undefined;
  readonly #prover: PoolProver;
  readonly #network: NetworkConfig;
  /** The relay and the snapshot host: the only origins the app itself fetches from (the RPC goes through b2-core). */
  readonly #fetch: typeof fetch;
  #rpcUrl: string;
  #sponsor: TransactionSigner | undefined;
  #conn: B2Connection | undefined;
  #wallet: B2Wallet | undefined;
  #keys: B2Keys | undefined;
  #public: KeyPairSigner | undefined;
  #store: EncryptedStateStore | undefined;
  #busy: string | undefined;
  #syncing: Promise<void> | undefined;
  #rpcDown = false;
  #retry: NodeJS.Timeout | undefined;
  #proverDied = false;
  #lastSync: { at: number; transactions: number } | undefined;

  constructor(paths: EnginePaths, emit: (event: EngineEvent) => void, record?: TestRecord, network: NetworkConfig = BUILD_NETWORK) {
    this.#paths = paths;
    this.#emit = emit;
    this.#record = record;
    this.#network = network;
    const origins = [network.relayUrl, network.snapshotUrl].flatMap((url) => (url && rpcUrlAllowed(url) ? [new URL(url).origin] : []));
    this.#fetch = guardedFetch(() => origins, (url, method, body) => this.#record?.net.push({ url, method, body, at: Date.now() }));
    this.#prover = new PoolProver(
      { binary: paths.poolProver, keysDir: paths.poolKeys },
      (url) => this.#record?.net.push({ url, method: "GET", body: "", at: Date.now() }),
      (state) => {
        void this.#log(`prover ${state}`);
        this.#emit(state === "unavailable" ? { type: "prover", state, code: "PROVER_UNAVAILABLE", message: messageFor("PROVER_STOPPED") } : { type: "prover", state });
      },
    );
    this.#rpcUrl = this.#mainnet ? "" : paths.defaultRpcUrl;
  }

  get #mainnet(): boolean {
    return this.#network.network === "mainnet-beta";
  }

  get proverPid(): number | undefined {
    return this.#prover.pid;
  }

  get proverState(): { state: ProverState; restartsInWindow: number; exits: number } {
    return { state: this.#prover.unavailable ? "unavailable" : this.#prover.pid === undefined ? "restarting" : "up", restartsInWindow: this.#prover.restartsInWindow, exits: this.#prover.exits };
  }

  async start(): Promise<void> {
    await mkdir(this.#paths.userData, { recursive: true, mode: 0o700 });
    const settings = await readFile(join(this.#paths.userData, "settings.json"), "utf8").then((text) => JSON.parse(text) as { rpcUrl?: string }, () => ({}) as { rpcUrl?: string });
    if (settings.rpcUrl && (this.#mainnet ? rpcUrlAllowed(settings.rpcUrl) : isLoopbackUrl(settings.rpcUrl))) this.#rpcUrl = settings.rpcUrl;
    if (LOCALNET_ONLY && !this.#mainnet && this.#paths.sponsorFile) {
      const bytes = JSON.parse(await readFile(this.#paths.sponsorFile, "utf8")) as number[];
      this.#sponsor = await createKeyPairSignerFromBytes(new Uint8Array(bytes));
    }
    await this.#log("started");
    await this.probeRpc();
  }

  /** One getHealth to the RPC; a failure shows the RPC as down and keeps retrying. */
  async probeRpc(): Promise<boolean> {
    if (!this.#rpcUrl) return false;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" });
    this.#record?.net.push({ url: this.#rpcUrl, method: "POST", body, at: Date.now() });
    const up = await fetch(this.#rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }) }).then((response) => response.ok, () => false);
    this.#markRpc(up, up ? undefined : messageFor("RPC_UNAVAILABLE"));
    return up;
  }

  async #log(line: string): Promise<void> {
    await appendFile(join(this.#paths.userData, "app.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }).catch(() => undefined);
  }

  async status(): Promise<{ network: NetworkConfig["network"]; rpcRequired: boolean; wallet: boolean; unlocked: boolean; address: string | null; rpcUrl: string; rpc: "up" | "down"; rpcMessage: string | null; sponsor: string | null; lastSync: { at: number; transactions: number } | null; busy: string | null; pending: string[]; prover: "up" | "unavailable" }> {
    const stored = await keystoreAddress(this.#paths.userData).catch(() => undefined);
    return {
      network: this.#network.network,
      rpcRequired: this.#mainnet && !this.#rpcUrl,
      wallet: stored !== undefined,
      unlocked: this.#wallet !== undefined,
      address: stored ?? null,
      rpcUrl: this.#rpcUrl,
      rpc: this.#rpcDown ? "down" : "up",
      rpcMessage: this.#rpcDown ? messageFor("RPC_UNAVAILABLE") : null,
      sponsor: this.#sponsor?.address ?? null,
      lastSync: this.#lastSync ?? null,
      busy: this.#busy ?? null,
      pending: this.#wallet?.pendingTransactions() ?? [],
      prover: this.#prover.unavailable ? "unavailable" : "up",
    };
  }

  #onRequest = (request: NetworkRequest) => {
    this.#record?.net.push({ url: request.url, method: request.method, body: request.body, at: request.at });
    if (!this.#busy) return;
    let method = "";
    try {
      method = (JSON.parse(request.body) as { method?: string }).method ?? "";
    } catch {
      // not JSON-RPC
    }
    if (request.url.includes("/prove")) this.#emit({ type: "operation", operation: this.#busy, phase: "proving" });
    else if (method === "sendTransaction") this.#emit({ type: "operation", operation: this.#busy, phase: "submitting" });
  };

  /** The native vault-prover, one child process per request, as b2-core runs it, telling the renderer when it proves. */
  #vaultTransport = (request: Uint8Array): Promise<Uint8Array> => {
    if (this.#busy && (decode(request) as { op?: string }).op === "prove") this.#emit({ type: "operation", operation: this.#busy, phase: "proving" });
    return new Promise((resolve, reject) => {
      const child = spawn(this.#paths.vaultProver, [this.#paths.zkDir], { stdio: ["pipe", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 || code === 2 ? resolve(new Uint8Array(Buffer.concat(chunks))) : reject(new Error(`vault-prover exited with ${code}`))));
      child.stdin.end(request);
    });
  };

  async #connect(): Promise<B2Connection> {
    if (this.#conn) return this.#conn;
    if (this.#mainnet) {
      if (!this.#rpcUrl) throw new AppError("RPC_REQUIRED", messageFor("RPC_REQUIRED"));
      // Every session checks the network again: the address may now serve another chain.
      await this.#checkGenesis(this.#rpcUrl);
    }
    const proverUrl = await this.#prover.url();
    this.#conn = await connect({
      endpoints: { solanaRpcUrl: this.#rpcUrl, indexerUrl: this.#paths.indexerUrl, proverUrl },
      onRequest: this.#onRequest,
      ...(this.#mainnet ? { allowOrigins: [new URL(this.#rpcUrl).origin] } : {}),
    });
    return this.#conn;
  }

  async #checkGenesis(url: string): Promise<void> {
    this.#record?.net.push({ url, method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }), at: Date.now() });
    await checkGenesisHash(url, this.#network.genesisHash ?? "").catch((error: unknown) => {
      throw error instanceof B2Error && error.code === "WRONG_NETWORK" ? new AppError("WRONG_NETWORK", messageFor("WRONG_NETWORK")) : toAppError(error);
    });
  }

  #vaultConfig(): VaultConfig {
    const artifacts = { proverBin: this.#paths.vaultProver, zkDir: this.#paths.zkDir, transport: this.#vaultTransport };
    if (!this.#mainnet) return { ...DEFAULT_VAULT_CONFIG, artifacts };
    if (!this.#network.vaultProgramId || !this.#network.vaultState) throw new AppError("VAULT_NOT_DEPLOYED", messageFor("VAULT_NOT_DEPLOYED"));
    return { programId: toAddress(this.#network.vaultProgramId), stateAccount: toAddress(this.#network.vaultState), universal: this.#network.vaultUniversal === true, artifacts };
  }

  /** Fee payer for this operation (`sponsorRoute`): the wallet's sponsor (localnet), the public account, or the relay. */
  async #fee(operation: Operation, selfRescue = false): Promise<FeeRoute | undefined> {
    const route = sponsorRoute(this.#network.network, operation, selfRescue);
    if (route === "sponsor") return undefined;
    if (route === "public") return { sponsor: this.#public! };
    const relay = new RelayClient(this.#network.relayUrl ?? "", this.#fetch);
    return { relay, feePayer: (await relay.info()).feePayer };
  }

  /**
   * Mainnet, first start: the tree snapshot from B2_SNAPSHOT_URL, refused
   * unless its sha256 is the pinned one, imported; the sync goes on from it.
   */
  async #ensureSnapshot(wallet: B2Wallet): Promise<void> {
    const marker = join(this.#paths.userData, "snapshot.imported");
    if (!this.#mainnet || (await readFile(marker, "utf8").catch(() => undefined)) !== undefined) return;
    const file = join(this.#paths.userData, "snapshot.b2mirror");
    await downloadSnapshot({ url: this.#network.snapshotUrl ?? "", sha256: this.#network.snapshotSha256 ?? "", dest: file, fetchImpl: this.#fetch });
    const imported = await wallet.importMirror(file);
    if (!imported.accepted) throw new B2Error("SNAPSHOT_REJECTED", "state", "the snapshot did not match the chain");
    await writeFile(marker, `${this.#network.snapshotSha256}\n`, { mode: 0o600 });
    await this.#log("snapshot imported");
  }

  async #open(mnemonic: string, stateKey: Uint8Array): Promise<void> {
    const conn = await this.#connect();
    this.#store = new EncryptedStateStore(join(this.#paths.userData, "state"), stateKey);
    this.#keys = await B2Keys.fromMnemonic(mnemonic);
    this.#public = await publicAccountSigner(mnemonic);
    this.#wallet = await B2Wallet.open({
      mnemonic,
      connection: conn,
      ...(this.#sponsor ? { sponsor: this.#sponsor } : {}),
      store: this.#store,
      vault: this.#vaultConfig(),
      transactionCache: new FileTransactionCache(join(this.#paths.userData, "transactions")),
    });
    this.#emit({ type: "lock", locked: false });
    void this.sync();
  }

  #need(): B2Wallet {
    if (!this.#wallet) throw new AppError("LOCKED", messageFor("LOCKED"));
    return this.#wallet;
  }

  async create(password: string): Promise<{ phrase: string; address: string }> {
    if (await keystoreAddress(this.#paths.userData)) throw new AppError("WALLET_EXISTS", messageFor("WALLET_EXISTS"));
    if (password.length < 8) throw new AppError("PASSWORD_TOO_SHORT", messageFor("PASSWORD_TOO_SHORT"));
    const mnemonic = generateMnemonic();
    const address = await this.#store_(mnemonic, password);
    await this.#log("wallet created");
    return { phrase: mnemonic, address };
  }

  async restore(phrase: string, password: string): Promise<{ address: string }> {
    if (await keystoreAddress(this.#paths.userData)) throw new AppError("WALLET_EXISTS", messageFor("WALLET_EXISTS"));
    if (password.length < 8) throw new AppError("PASSWORD_TOO_SHORT", messageFor("PASSWORD_TOO_SHORT"));
    const mnemonic = phrase.trim().split(/\s+/).join(" ");
    const address = await this.#store_(mnemonic, password);
    await this.#log("wallet restored");
    return { address };
  }

  /** Encrypts a new wallet file and opens the wallet. */
  async #store_(mnemonic: string, password: string): Promise<string> {
    const keys = await B2Keys.fromMnemonic(mnemonic).catch((error: unknown) => {
      throw toAppError(error);
    });
    keys.destroy();
    const stateKey = new Uint8Array(randomBytes(32));
    await this.#open(mnemonic, stateKey);
    const address = await this.#wallet!.address();
    await writeKeystore(this.#paths.userData, password, { mnemonic, stateKey }, address);
    stateKey.fill(0);
    return address;
  }

  async unlock(password: string): Promise<{ address: string }> {
    if (this.#wallet) return { address: await this.#wallet.address() };
    const secrets = await readKeystore(this.#paths.userData, password);
    try {
      await this.#open(secrets.mnemonic, secrets.stateKey);
    } finally {
      secrets.stateKey.fill(0);
    }
    await this.#log("unlocked");
    return { address: await this.#wallet!.address() };
  }

  /** Clears the seed, the keys and the state key from memory. */
  async lock(): Promise<void> {
    await this.#wallet?.flush().catch(() => undefined);
    this.#wallet?.destroy();
    this.#keys?.destroy();
    this.#store?.close();
    this.#wallet = undefined;
    this.#keys = undefined;
    this.#public = undefined;
    this.#store = undefined;
    this.#emit({ type: "lock", locked: true });
    await this.#log("locked");
  }

  async address(): Promise<string> {
    return this.#need().address();
  }

  /** The public account (PUBLIC_ACCOUNT_PATH): its SOL and token balances. Two reads, both naming its address. */
  async publicAccount(): Promise<{ address: string; balances: { asset: string; amount: string }[] }> {
    this.#need();
    if (this.#busy === "send" || this.#busy === "unshield") throw new AppError("PUBLIC_READ_PAUSED", messageFor("PUBLIC_READ_PAUSED"));
    const conn = await this.#connect();
    const owner = this.#public!.address;
    try {
      const rpc = conn.client.solanaRpc;
      const lamports = (await rpc.getBalance(owner, { commitment: "confirmed" }).send()).value;
      const tokens = (await rpc.getTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM }, { encoding: "jsonParsed", commitment: "confirmed" }).send()).value;
      const balances: { asset: string; amount: string }[] = [{ asset: SOL, amount: amountText(lamports) }];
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

  async balances(): Promise<{ asset: string; amount: string }[]> {
    const wallet = this.#need();
    try {
      return (await wallet.balances()).map((entry) => ({ asset: entry.asset, amount: amountText(entry.amount) }));
    } catch (error) {
      throw this.#fail(error);
    }
  }

  async history(): Promise<{ direction: string; asset: string; amount: string; signature: string; counterparty: string | null; state: string }[]> {
    const wallet = this.#need();
    try {
      const entries: { direction: string; asset: string; amount: string; signature: string; counterparty: string | null; state: string }[] = (await wallet.history()).map((entry) => ({ direction: entry.direction, asset: entry.asset, amount: amountText(entry.amount), signature: entry.signature, counterparty: entry.counterparty ?? null, state: "confirmed" }));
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
    const mapped = toAppError(error, this.#proverDied);
    if (mapped.code === "RPC_UNAVAILABLE") this.#markRpc(false, mapped.message);
    void this.#log(`error ${mapped.code}`);
    return mapped;
  }

  /** Syncs the mirror and the wallet; one at a time. Pending spends resolve here. */
  sync(): Promise<void> {
    this.#syncing ??= (async () => {
      const wallet = this.#wallet;
      if (!wallet) return;
      this.#emit({ type: "sync", phase: "syncing", ...(this.#lastSync ? { transactions: this.#lastSync.transactions } : {}) });
      try {
        await this.#ensureSnapshot(wallet);
        const { mirror } = await wallet.syncAll();
        if (mirror.rebuilt) await this.#log("mirror rebuilt from full replay");
        this.#lastSync = { at: Date.now(), transactions: mirror.counts.transactions };
        this.#markRpc(true);
        this.#emit({
          type: "sync",
          phase: "synced",
          transactions: mirror.counts.transactions,
          fetched: mirror.fetched,
          ...(mirror.rebuilt ? { rebuilt: true, message: "Incremental state disagreed with the chain; rebuilt from a full replay." } : {}),
        });
      } catch (error) {
        const mapped = this.#fail(error);
        this.#emit({ type: "sync", phase: "failed", message: mapped.message });
      }
    })().finally(() => {
      this.#syncing = undefined;
    });
    return this.#syncing;
  }

  async #operation<T>(name: string, run: (wallet: B2Wallet) => Promise<T & { signature: string }>): Promise<{ signature: string; state: "confirmed" }> {
    const wallet = this.#need();
    if (this.#busy) throw new AppError("BUSY", messageFor("BUSY"));
    this.#busy = name;
    this.#proverDied = false;
    const exits = this.#prover.exits;
    this.#emit({ type: "operation", operation: name, phase: "building" });
    this.#prover.hold();
    try {
      // After the restart limit, the user's next operation is the retry that starts the prover again.
      if (this.#prover.unavailable) {
        await this.#prover.retry().catch(() => {
          throw new AppError("PROVER_UNAVAILABLE", messageFor("PROVER_STOPPED"));
        });
        this.#emit({ type: "prover", state: "up" });
      }
      const sent = await run(wallet);
      this.#emit({ type: "operation", operation: name, phase: "confirmed", signature: sent.signature });
      await this.#log(`${name} confirmed`);
      return { signature: sent.signature, state: "confirmed" };
    } catch (error) {
      this.#proverDied = this.#prover.exits !== exits;
      const mapped = this.#fail(error);
      this.#proverDied = false;
      if (mapped.code === "CONFIRM_UNKNOWN") {
        this.#emit({ type: "operation", operation: name, phase: "pending", ...(mapped.signature ? { signature: mapped.signature } : {}), message: mapped.message });
        await this.#log(`${name} pending`);
        throw mapped;
      }
      this.#emit({ type: "operation", operation: name, phase: "failed", message: mapped.message });
      throw mapped;
    } finally {
      this.#busy = undefined;
      this.#prover.release();
      void this.sync();
    }
  }

  shield(input: { asset: string; amount: string }) {
    return this.#operation("shield", async (wallet) => {
      const fee = await this.#fee("shield");
      const own = fee && "sponsor" in fee ? { sponsor: fee.sponsor, payFeeFromSource: true } : {};
      return wallet.shield({ from: this.#public!, asset: input.asset as AssetName, amount: parseAmount(input.amount), ...own });
    });
  }

  send(input: { to: string; asset: string; amount: string }) {
    return this.#operation("send", async (wallet) => {
      const fee = await this.#fee("send");
      return wallet.send({ to: input.to, asset: input.asset as AssetName, amount: parseAmount(input.amount), ...(fee ? { fee } : {}) });
    });
  }

  /** `selfRescue` (mainnet): the fee is paid from the public account, not through the relay. */
  unshield(input: { to: string; asset: string; amount: string; selfRescue?: boolean }) {
    return this.#operation("unshield", async (wallet) => {
      let to: Address;
      try {
        to = toAddress(input.to);
      } catch {
        throw new AppError("ADDRESS_INVALID", "That is not a Solana address.");
      }
      const fee = await this.#fee("unshield", input.selfRescue === true);
      return wallet.unshield({ to, asset: input.asset as AssetName, amount: parseAmount(input.amount), ...(fee ? { fee } : {}) });
    });
  }

  async settings(): Promise<{ rpcUrl: string; sponsor: string | null; network: NetworkConfig["network"] }> {
    return { rpcUrl: this.#rpcUrl, sponsor: this.#sponsor?.address ?? null, network: this.#network.network };
  }

  /**
   * Changes the RPC. Localnet: anything but a loopback URL is refused with
   * b2-core's own error. Mainnet: an https URL whose getGenesisHash is
   * mainnet's; it is kept in this computer's settings and sent nowhere else.
   */
  async setRpc(url: string): Promise<{ rpcUrl: string }> {
    if (this.#mainnet) {
      url = url.trim();
      if (!rpcUrlAllowed(url)) throw new AppError("RPC_URL_INVALID", messageFor("RPC_URL_INVALID"));
      await this.#checkGenesis(url);
    } else if (!isLoopbackUrl(url)) throw new AppError("NETWORK_EGRESS_BLOCKED", messageFor("NETWORK_EGRESS_BLOCKED"));
    this.#rpcUrl = url;
    await writeFile(join(this.#paths.userData, "settings.json"), `${JSON.stringify({ rpcUrl: url })}\n`, { mode: 0o600 });
    this.#conn = undefined;
    this.#rpcDown = false;
    // The wallet's connection is fixed when it opens: it reconnects on the next unlock.
    if (this.#wallet) await this.lock();
    return { rpcUrl: url };
  }

  async quit(): Promise<void> {
    if (this.#retry) clearInterval(this.#retry);
    await this.lock().catch(() => undefined);
    this.#prover.stop();
  }

  static keystoreFile(): string {
    return KEYSTORE_FILE;
  }
}

function parseAmount(text: string): bigint {
  if (!/^\d+$/.test(text.trim())) throw new AppError("AMOUNT_INVALID", messageFor("AMOUNT_INVALID"));
  return BigInt(text.trim());
}
