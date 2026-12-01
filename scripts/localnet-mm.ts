// Localnet market makers as real processes (apps/mm/src/main.ts): keys in
// files under the work directory (mode 600), funded by airdrop; MM1's private
// inventory shielded before it starts. Nothing is printed. Used by the tests
// and `pnpm demo:send`.

import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createKeyPairSignerFromBytes, generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, SOL, connect, endpointsFromEnv, generateMnemonic, type B2Connection, type VaultConfig } from "b2-core";

const ROOT = new URL("..", import.meta.url).pathname;
const SOL_1 = 1_000_000_000n;

async function airdrop(conn: B2Connection, to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

export async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** A 64-byte Solana keypair (secret then public) the process reads from a file. */
export function newKeypairBytes(): number[] {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  return [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
}

export interface MmOptions {
  readonly name: string;
  readonly role: "entry" | "exit";
  /** Private SOL shielded into its wallet before it starts (entry inventory). */
  readonly shield?: bigint;
  /** A fixed port; a free one otherwise. Kept across restarts. */
  readonly port?: number;
  readonly deadlines?: { readonly entryRefund: bigint; readonly entryLateClaim: bigint; readonly exitRefund: bigint; readonly exitLateClaim?: bigint };
  /** More MM_* settings (e.g. MM_TEST_MISBEHAVE, MM_SPREAD_BPS). */
  readonly env?: Record<string, string>;
  /** The vault program (the localnet one by default): its inventory is shielded there, and the process is told. */
  readonly vault?: VaultConfig;
  /** Exit: lamports airdropped to each of its three hot wallets (20 SOL by default). */
  readonly hotFunding?: bigint;
  /** Entry: a public wallet (wallet.json) that swept J balances go to and top-ups arrive at (MM_WALLET_FILE). */
  readonly wallet?: boolean;
}

/** One market maker process; `start` again after `kill` or `stop` continues from its database. */
export class MmProcess {
  readonly name: string;
  readonly port: number;
  readonly url: string;
  readonly dbPath: string;
  readonly feePayer: Address;
  readonly hotWallets: readonly Address[];
  readonly sweepTo: Address;
  readonly #env: Record<string, string>;
  #child: ChildProcess | undefined;
  #exited: Promise<NodeJS.Signals | number | null> | undefined;
  stderr = "";
  /** Where the chain state came from at the last start (see `MarketMaker.chainSource`). */
  chainSource = "";

  constructor(init: { name: string; port: number; dbPath: string; feePayer: Address; hotWallets: readonly Address[]; sweepTo: Address; env: Record<string, string> }) {
    this.name = init.name;
    this.port = init.port;
    this.url = `http://127.0.0.1:${init.port}`;
    this.dbPath = init.dbPath;
    this.feePayer = init.feePayer;
    this.hotWallets = init.hotWallets;
    this.sweepTo = init.sweepTo;
    this.#env = init.env;
  }

  /** Its MM_* and endpoint settings (localnet test values), e.g. to write an env file. */
  get settings(): Readonly<Record<string, string>> {
    return { ...this.#env };
  }

  get running(): boolean {
    return this.#child !== undefined && this.#child.exitCode === null && this.#child.signalCode === null;
  }

  /** Starts the process with its settings and `extra` on top (until the next start); resolves once it listens. */
  async start(extra: Record<string, string> = {}): Promise<void> {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", join(ROOT, "scripts", "resolve-ts.mjs"), join(ROOT, "apps", "mm", "src", "main.ts")], {
      cwd: ROOT,
      env: { ...process.env, ...this.#env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#child = child;
    this.#exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve(signal ?? code)));
    child.stderr!.on("data", (chunk: Buffer) => (this.stderr = (this.stderr + chunk.toString("utf8")).slice(-8_000)));
    let out = "";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name} did not start: ${this.stderr.split("\n").slice(-5).join(" | ")}`)), 180_000);
      child.stdout!.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (/market maker \(\w+\) on http/.test(out)) {
          clearTimeout(timer);
          this.chainSource = /chain from the (\w+)/.exec(out)?.[1] ?? "";
          resolve();
        }
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error(`${this.name} exited while starting: ${this.stderr.split("\n").slice(-5).join(" | ")}`));
      });
    });
  }

  /** Resolves with the signal or exit code once the process ends. */
  exited(): Promise<NodeJS.Signals | number | null> {
    return this.#exited ?? Promise.resolve(null);
  }

  async kill(signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
    if (!this.running) return;
    this.#child!.kill(signal);
    await this.exited();
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.#child!.kill("SIGTERM");
    const ended = await Promise.race([this.exited(), new Promise((resolve) => setTimeout(() => resolve("timeout"), 10_000))]);
    if (ended === "timeout") await this.kill("SIGKILL");
  }

  async restart(extra: Record<string, string> = {}): Promise<void> {
    await this.stop();
    await this.start(extra);
  }

  /** Runs an admin tool of apps/mm/src (shield.ts, sweep-now.ts, mm.ts) with this market maker's settings and `extra`; resolves with its output. */
  tool(script: string, args: string[] = [], extra: Record<string, string> = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", join(ROOT, "scripts", "resolve-ts.mjs"), join(ROOT, "apps", "mm", "src", script), ...args], {
        cwd: ROOT,
        env: { ...process.env, ...this.#env, ...extra },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
      child.stderr!.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
      child.once("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${script} exited ${code}: ${err.trim().split("\n").slice(-3).join(" | ")}`))));
    });
  }
}

const children = new Set<MmProcess>();
process.once("exit", () => {
  for (const mm of children) if (mm.running) void mm.kill("SIGKILL");
});

/** Makes a market maker's keys and funds, then starts its process. */
export async function createMm(work: string, options: MmOptions): Promise<MmProcess> {
  await mkdir(work, { recursive: true });
  const conn = await connect();
  const dir = join(work, options.name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const feePayerBytes = newKeypairBytes();
  const feePayer = await createKeyPairSignerFromBytes(Uint8Array.from(feePayerBytes));
  await airdrop(conn, feePayer.address, 50n * SOL_1);
  const hotBytes = [newKeypairBytes(), newKeypairBytes(), newKeypairBytes()];
  const hot = await Promise.all(hotBytes.map((bytes) => createKeyPairSignerFromBytes(Uint8Array.from(bytes))));
  if (options.role === "exit" && (options.hotFunding ?? 1n) > 0n) for (const wallet of hot) await airdrop(conn, wallet.address, options.hotFunding ?? 20n * SOL_1);
  const walletBytes = options.wallet ? newKeypairBytes() : undefined;
  const sweepTo = walletBytes ? (await createKeyPairSignerFromBytes(Uint8Array.from(walletBytes))).address : (await generateKeyPairSigner()).address;
  if (walletBytes) await writeFile(join(dir, "wallet.json"), JSON.stringify(walletBytes), { mode: 0o600 });
  const mnemonic = generateMnemonic();
  if (options.shield && options.shield > 0n) {
    const funder = await generateKeyPairSigner();
    await airdrop(conn, funder.address, options.shield + SOL_1);
    const wallet = await B2Wallet.open({ mnemonic, connection: conn, sponsor: feePayer, store: new MemoryStateStore(), vault: options.vault ?? DEFAULT_VAULT_CONFIG });
    await wallet.shield({ from: funder, asset: SOL, amount: options.shield });
    wallet.destroy();
  }
  const write = (name: string, text: string) => writeFile(join(dir, name), text, { mode: 0o600 });
  await write("mnemonic", mnemonic);
  await write("fee-payer.json", JSON.stringify(feePayerBytes));
  await write("hot-wallets.json", JSON.stringify(hotBytes));
  const port = options.port ?? (await freePort());
  const endpoints = endpointsFromEnv();
  const deadlines = options.deadlines;
  const mm = new MmProcess({
    name: options.name,
    port,
    dbPath: join(dir, "sessions.db"),
    feePayer: feePayer.address,
    hotWallets: hot.map((wallet) => wallet.address),
    sweepTo,
    env: {
      ZOLANA_ENDPOINT: endpoints.solanaRpcUrl,
      ZOLANA_INDEXER_URL: endpoints.indexerUrl,
      ZOLANA_PROVER_URL: endpoints.proverUrl,
      MM_ROLE: options.role,
      MM_PORT: String(port),
      MM_DB: join(dir, "sessions.db"),
      MM_DB_KEY: randomBytes(32).toString("hex"),
      MM_IP_SALT: randomBytes(16).toString("hex"),
      MM_MNEMONIC_FILE: join(dir, "mnemonic"),
      MM_FEE_PAYER_FILE: join(dir, "fee-payer.json"),
      MM_HOT_WALLETS_FILE: join(dir, "hot-wallets.json"),
      MM_SWEEP_TO: sweepTo,
      ...(walletBytes ? { MM_WALLET_FILE: join(dir, "wallet.json") } : {}),
      MM_SWEEP_MIN_S: "0",
      MM_SWEEP_MAX_S: "0",
      MM_POLL_MS: "500",
      // Off unless a test sets them: the breaker and the hourly cap (tests/localnet/sec2.test.ts).
      MM_BREAKER_DROP_LAMPORTS: "1000000000000000",
      MM_MAX_HOURLY_LAMPORTS: "1000000000000000",
      ...(options.vault ? { MM_VAULT_PROGRAM_ID: options.vault.programId, ...(options.vault.stateAccount ? { MM_VAULT_STATE_ACCOUNT: options.vault.stateAccount } : {}), VAULT_PROVER_BIN: options.vault.artifacts.proverBin, VAULT_ZK_DIR: options.vault.artifacts.zkDir } : {}),
      ...(deadlines ? { MM_ENTRY_REFUND_SLOTS: deadlines.entryRefund.toString(), MM_ENTRY_LATE_CLAIM_SLOTS: deadlines.entryLateClaim.toString(), MM_EXIT_REFUND_SLOTS: deadlines.exitRefund.toString(), ...(deadlines.exitLateClaim ? { MM_EXIT_LATE_CLAIM_SLOTS: deadlines.exitLateClaim.toString() } : {}) } : {}),
      ...options.env,
    },
  });
  children.add(mm);
  await mm.start();
  return mm;
}

export interface LocalnetMms {
  readonly entry: MmProcess;
  readonly exit: MmProcess;
  readonly entryUrl: string;
  readonly exitUrl: string;
  stop(): Promise<void>;
}

/** MM1 (entry, with private inventory) and MM2 (exit). */
export async function startLocalnetMms(work: string, options: { entryPort?: number; exitPort?: number; shield?: bigint; deadlines?: MmOptions["deadlines"]; env?: Record<string, string> } = {}): Promise<LocalnetMms> {
  const common = { ...(options.deadlines ? { deadlines: options.deadlines } : {}), ...(options.env ? { env: options.env } : {}) };
  const entry = await createMm(work, { name: "mm1", role: "entry", shield: options.shield ?? 8n * SOL_1, ...(options.entryPort ? { port: options.entryPort } : {}), ...common });
  const exit = await createMm(work, { name: "mm2", role: "exit", ...(options.exitPort ? { port: options.exitPort } : {}), ...common });
  return {
    entry,
    exit,
    entryUrl: entry.url,
    exitUrl: exit.url,
    async stop() {
      await Promise.all([entry.stop(), exit.stop()]);
    },
  };
}
