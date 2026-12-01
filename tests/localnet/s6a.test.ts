// Milestone S6a: operations for the live market makers, on localnet. The
// treasury finds its fees by a normal restore (new fees encrypted to its
// address, earlier ones backfilled from MM2's permanent fee ledger); an
// encrypted backup restores a market maker that resumes its session; pause and
// withdraw; automatic rebalancing between MM1 and MM2; top-ups and the
// published maximum move.
//
//   bash scripts/localnet.sh run -- pnpm exec vitest run tests/localnet/s6a.test.ts

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, RelayClient, SOL, connect, type B2Connection, type PublishedOpening } from "b2-core";
import { Chain, decodeCode, entryAmounts, exitAmounts, planParts, startMove, type StartedMove } from "b2-settlement-client";
import { MmProcess, createMm, freePort, type MmOptions } from "../../scripts/localnet-mm.ts";
import { LOCALNET_TREASURY_MNEMONIC } from "../../scripts/localnet-keys.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const SOL_1 = 1_000_000_000n;
const ROOT = new URL("../..", import.meta.url).pathname;
const ADMIN = "a1".repeat(32);
const PEER = "b2".repeat(32);
const DEADLINES = { entryRefund: 120n, entryLateClaim: 240n, exitRefund: 120n };
let conn: B2Connection;
let chain: Chain;
let work: string;
let relay: LocalnetRelay;
let treasuryAddress: string;
const mms: MmProcess[] = [];

const airdrop = async (to: Address, amount: bigint) => {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
};

async function until(check: () => Promise<boolean>, ms: number, step = 1_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return true;
    await new Promise((resolve) => setTimeout(resolve, step));
  }
  return check().catch(() => false);
}

const json = async <T>(response: Response): Promise<T> => (await response.json()) as T;
const admin = (mm: MmProcess, path: string, body: unknown = {}) =>
  fetch(`${mm.url}${path}`, { method: path === "/admin/fees" ? "GET" : "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, ...(path === "/admin/fees" ? {} : { body: JSON.stringify(body) }) });
const maxMove = async (mm: MmProcess) => BigInt((await json<{ maxMoveLamports: string }>(await fetch(`${mm.url}/config`))).maxMoveLamports);
const privateOf = async (mm: MmProcess) => {
  const wallet = await B2Wallet.open({ mnemonic: (await readFile(mm.settings["MM_MNEMONIC_FILE"]!, "utf8")).trim(), connection: conn, store: new MemoryStateStore() });
  try {
    await wallet.syncAll();
    return (await wallet.balances()).find((entry) => entry.asset === SOL)?.amount ?? 0n;
  } finally {
    wallet.destroy();
  }
};
const hotOf = async (mm: MmProcess) => (await Promise.all(mm.hotWallets.map((wallet) => chain.balance(wallet)))).reduce((a, b) => a + b, 0n);

/** The treasury wallet restored from its phrase, with published openings; its SOL balance. */
async function treasuryBalance(openings: readonly PublishedOpening[] = []): Promise<bigint> {
  const wallet = await B2Wallet.open({ mnemonic: LOCALNET_TREASURY_MNEMONIC, connection: conn, store: new MemoryStateStore(), publishedOpenings: async () => openings });
  try {
    await wallet.syncAll();
    return (await wallet.balances()).find((entry) => entry.asset === SOL)?.amount ?? 0n;
  } finally {
    wallet.destroy();
  }
}

/** MM1 (entry, with a public wallet) and MM2 (exit) that know each other. */
async function pair(name: string, options: { shield: bigint; hot?: bigint; env?: Record<string, string>; mm1Env?: Record<string, string>; mm2Env?: Record<string, string> }): Promise<[MmProcess, MmProcess]> {
  const [p1, p2] = [await freePort(), await freePort()];
  const dir = join(work, name);
  const common = { MM_ADMIN_TOKEN: ADMIN, MM_PEER_SECRET: PEER, MM_TREASURY_ADDRESS: treasuryAddress, MM_LOG: "1", ...options.env };
  const one: MmOptions = { name: "mm1", role: "entry", shield: options.shield, wallet: true, port: p1, deadlines: DEADLINES, env: { ...common, MM_PEER_URL: `http://127.0.0.1:${p2}`, ...options.mm1Env } };
  const two: MmOptions = { name: "mm2", role: "exit", port: p2, deadlines: DEADLINES, ...(options.hot !== undefined ? { hotFunding: options.hot } : {}), env: { ...common, MM_PEER_URL: `http://127.0.0.1:${p1}`, ...options.mm2Env } };
  const mm1 = await createMm(dir, one);
  const mm2 = await createMm(dir, two);
  mms.push(mm1, mm2);
  return [mm1, mm2];
}

async function begin(mm1: MmProcess, mm2: MmProcess, amount: bigint): Promise<{ started: StartedMove; to: Address }> {
  const to = (await generateKeyPairSigner()).address;
  const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500 });
  return { started, to };
}

/** One fast move, funded from fresh SOL; returns the B2 fees its exit parts paid. */
async function move(mm1: MmProcess, mm2: MmProcess, amount: bigint, begun?: { started: StartedMove; to: Address }): Promise<bigint> {
  const { started, to } = begun ?? (await begin(mm1, mm2, amount));
  const funder = await generateKeyPairSigner();
  await airdrop(funder.address, amount + 10_000_000n);
  await chain.transfer(funder, started.depositAddress, amount);
  await started.move.run().catch((error: unknown) => {
    const tail = (mm: MmProcess) => mm.stderr.split("\n").filter((line) => line.startsWith("[mm]")).slice(-6).join(" | ");
    throw new Error(`${String(error)}; ${mm1.name}: ${tail(mm1)}; ${mm2.name}: ${tail(mm2)}`);
  });
  const parts = planParts(decodeCode(started.code).seed, entryAmounts(amount).value, "fast");
  expect(await chain.balance(to), "the receiver gets the quoted payout").toBe(parts.reduce((sum, part) => sum + exitAmounts(part.value).payout, 0n));
  return parts.reduce((sum, part) => sum + exitAmounts(part.value).fee, 0n);
}

/** Runs a command with `secret` typed at its terminal prompts (age reads only from a terminal). */
function withTty(command: string, args: string[], secret: string, env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  const quoted = [command, ...args].map((part) => `{${part}}`).join(" ");
  const script = `set timeout 120; spawn ${quoted}; while 1 { expect -re {(?i)passphrase} { send -- "$env(S6A_SECRET)\\r" } eof { break } timeout { exit 99 } }; catch wait result; exit [lindex $result 3]`;
  return new Promise((resolve) => {
    const child = spawn("expect", ["-c", script], { env: { ...process.env, ...env, S6A_SECRET: secret }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.once("exit", (code) => resolve({ code, out }));
  });
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-s6a-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  const treasury = await B2Wallet.open({ mnemonic: LOCALNET_TREASURY_MNEMONIC, connection: conn, store: new MemoryStateStore() });
  treasuryAddress = await treasury.address();
  treasury.destroy();
}, 300_000);

afterAll(async () => {
  for (const mm of mms) await mm.stop().catch(() => undefined);
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("S6a: operations for the live market makers", () => {
  it("T1 treasury: a fresh restore shows exactly the fees of two moves, the earlier one backfilled, with the session data deleted", async () => {
    const before = await treasuryBalance();
    // Move 1 as before S6a: MM2 without the treasury address encrypts each fee to the lock's viewing key.
    const [mm1, mm2] = await pair("t1", { shield: 2n * SOL_1, mm2Env: { MM_TREASURY_ADDRESS: "" } });
    const first = await move(mm1, mm2, 50_000_000n);
    expect(await treasuryBalance(), "the treasury cannot see a fee encrypted to a lock").toBe(before);

    // The backfill seals those fees to the treasury into MM2's fee ledger; then MM2 runs with the treasury address.
    await mm2.stop();
    expect(await mm2.tool("backfill-fees.ts", [], { MM_TREASURY_ADDRESS: treasuryAddress })).toMatch(/^backfilled [1-9]\d* fee opening\(s\)/m);
    await mm2.start({ MM_TREASURY_ADDRESS: treasuryAddress });
    const second = await move(mm1, mm2, 60_000_000n);
    expect(await treasuryBalance(), "the second move's fees are found by the restore alone").toBe(before + second);

    // Retention deletes every finished session; the fee ledger stays.
    await mm2.restart({ MM_TREASURY_ADDRESS: treasuryAddress, MM_RETENTION_DAYS: "0.00001" });
    await mm1.restart({ MM_RETENTION_DAYS: "0.00001" });
    const count = (mm: MmProcess, table: string) => {
      const db = new DatabaseSync(mm.dbPath, { readOnly: true });
      try {
        return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
      } finally {
        db.close();
      }
    };
    expect(await until(async () => count(mm1, "sealed_sessions") === 0 && count(mm2, "sealed_sessions") === 0, 60_000), "the session data is deleted").toBe(true);
    expect(count(mm2, "fee_ledger"), "the fee ledger keeps both moves' fee notes").toBeGreaterThanOrEqual(2);
    const openings = (await json<{ openings: PublishedOpening[] }>(await admin(mm2, "/admin/fees"))).openings;
    expect((await fetch(`${mm2.url}/admin/fees`)).status, "the ledger is the operator's").toBe(401);
    expect(await treasuryBalance(openings), "a fresh restore with the published openings shows exactly both moves' fees").toBe(before + first + second);
    await mm1.stop();
    await mm2.stop();
  }, 1_800_000);

  it("T2 backup and restore: the encrypted archive holds no plaintext key, a wrong passphrase fails, and the restored MM1 resumes its open session", async () => {
    const [mm1, mm2] = await pair("t2", { shield: SOL_1 });
    const dir = join(work, "t2");
    // A move whose entry session is open (locked), then MM1 stops.
    const begun = await begin(mm1, mm2, 40_000_000n);
    await mm1.stop();
    for (const mm of [mm1, mm2]) await writeFile(join(dir, `${mm.name}.env`), Object.entries(mm.settings).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });

    const passphrase = "s6a throwaway passphrase 7f3e";
    const packed = await withTty("bash", [join(ROOT, "deploy/mm/backup.sh")], passphrase, { B2_DIR: dir });
    expect(packed.code, packed.out).toBe(0);
    const archive = /(\/[^\s\x1b]+\.tar\.age)\s*$/.exec(packed.out.trim())![1]!;
    const bytes = await readFile(archive);
    const mnemonic = (await readFile(mm1.settings["MM_MNEMONIC_FILE"]!, "utf8")).trim();
    const feePayer = (await readFile(mm1.settings["MM_FEE_PAYER_FILE"]!, "utf8")).slice(0, 40);
    for (const known of [mnemonic, mnemonic.split(" ").slice(0, 3).join(" "), mm1.settings["MM_DB_KEY"]!, mm2.settings["MM_DB_KEY"]!, ADMIN, PEER, feePayer, passphrase]) {
      expect(bytes.includes(Buffer.from(known)), "no known secret in the archive").toBe(false);
    }
    expect(packed.out.includes(passphrase), "the passphrase is not echoed").toBe(false);

    const wrong = await withTty("bash", [join(ROOT, "deploy/mm/restore.sh"), archive, join(work, "t2-wrong")], "not the passphrase");
    expect(wrong.code, "a wrong passphrase fails").not.toBe(0);

    // A clean machine: MM1's files are gone; the archive restores them.
    await rm(join(dir, "mm1"), { recursive: true, force: true });
    const restoredDir = join(work, "t2-restored");
    const restored = await withTty("bash", [join(ROOT, "deploy/mm/restore.sh"), archive, restoredDir], passphrase);
    expect(restored.code, restored.out).toBe(0);
    const env = Object.fromEntries(
      (await readFile(join(restoredDir, "mm1.env"), "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).replaceAll(join(dir, "mm1"), join(restoredDir, "mm1"))]),
    );
    const back = new MmProcess({ name: "mm1-restored", port: mm1.port, dbPath: env["MM_DB"]!, feePayer: mm1.feePayer, hotWallets: [], sweepTo: mm1.sweepTo, env });
    mms.push(back);
    await back.start();
    await move(back, mm2, 40_000_000n, begun);
    await back.stop();
    await mm2.stop();
  }, 1_800_000);

  it("T3 pause and withdraw: refused with a session in flight; after pause and idle, withdraw --all empties both to the address, less fees", async () => {
    const [mm1, mm2] = await pair("t3", { shield: SOL_1, hot: 300_000_000n });
    const cli = (mm: MmProcess, args: string[]) => mm.tool("mm.ts", args);
    const sink = (await generateKeyPairSigner()).address;
    const begun = await begin(mm1, mm2, 50_000_000n);
    expect(await cli(mm1, ["pause"])).toMatch(/paused=true/);
    expect((await json<{ paused: boolean }>(await fetch(`${mm1.url}/health`))).paused).toBe(true);
    const quote = await fetch(`${mm1.url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "cd".repeat(32), side: "entry", amount: "20000000" }) });
    expect([quote.status, (await json<{ error: string }>(quote)).error], "no new quotes while paused").toEqual([503, "paused"]);
    await expect(cli(mm1, ["withdraw", "--to", sink, "--all"]), "refused with a session in flight").rejects.toThrow(/sessions_in_flight/);
    await expect(cli(mm2, ["withdraw", "--to", sink, "--all"]), "refused unless paused").rejects.toThrow(/not_paused/);

    // The running move finishes while MM1 is paused.
    await move(mm1, mm2, 50_000_000n, begun);
    expect(await cli(mm2, ["pause"])).toMatch(/paused=true/);
    const held = (await privateOf(mm1)) + (await privateOf(mm2)) + (await hotOf(mm2)) + (await chain.balance(mm1.sweepTo)) + (await chain.balance(mm1.feePayer)) + (await chain.balance(mm2.feePayer));
    const sent: string[] = [];
    for (const mm of [mm1, mm2]) {
      expect(await until(async () => {
        try {
          sent.push(await cli(mm, ["withdraw", "--to", sink, "--all"]));
          return true;
        } catch (error) {
          if (/sessions_in_flight/.test(String(error))) return false;
          throw error;
        }
      }, 300_000, 3_000), `${mm.name} goes idle and withdraws`).toBe(true);
    }
    expect(sent.join("\n")).toMatch(/^sent \d+ from private: \w+$/m);
    expect(await privateOf(mm1), "at most a few lamports of change per note").toBeLessThan(100n);
    expect(await privateOf(mm2), "at most a few lamports of change per note").toBeLessThan(100n);
    for (const account of [...mm2.hotWallets, mm1.sweepTo, mm1.feePayer, mm2.feePayer]) expect(await chain.balance(account), "every public account is empty").toBe(0n);
    const received = await chain.balance(sink);
    expect(received, "the address gets everything but the fees").toBeLessThan(held);
    expect(held - received, "fees: 0.25% of the private balance plus network fees").toBeLessThan(held / 200n + 10_000_000n);
    expect(await cli(mm1, ["resume"])).toMatch(/paused=false/);
  }, 1_800_000);

  it("T4 rebalancing: moves totalling three times MM1's starting private balance all complete, and both balances return to their targets", async () => {
    const start = 300_000_000n;
    const fast = { MM_REBALANCE_WINDOW_S: "8", MM_REBALANCE_CHECK_S: "2", MM_TOPUP_SPACING_S: "2" };
    const [mm1, mm2] = await pair("t4", { shield: start, hot: 100_000_000n, env: fast });
    const target = (start + 300_000_000n) / 2n;
    let moved = 0n;
    let count = 0;
    while (moved < 3n * start) {
      let amount = 0n;
      // Half the published maximum: MM2's maximum falls while it pays this move's earlier parts.
      expect(await until(async () => {
        amount = [await maxMove(mm1), await maxMove(mm2), 200_000_000n].reduce((a, b) => (b < a ? b : a)) / 2n;
        return amount >= 20_000_000n;
      }, 300_000, 2_000), `move ${count + 1}: the maximum move recovers`).toBe(true);
      await move(mm1, mm2, amount);
      moved += amount;
      count++;
    }
    // The tolerance is the band rebalancing keeps: a side under 40% of its target is refilled to the target.
    let seen = "";
    const near = async () => {
      const [p1, pub2] = [await privateOf(mm1), await hotOf(mm2)];
      seen = `MM1 private ${p1}, MM2 public ${pub2}, target ${target}, rebalances ${(mm2.stderr.match(/rebalance \w+: sent/g) ?? []).length}`;
      return p1 * 100n >= target * 40n && pub2 * 100n >= target * 40n && p1 <= target * 2n && pub2 <= target * 2n;
    };
    const back = await until(near, 600_000, 5_000);
    expect(back, `MM1's private and MM2's public balance are within the rebalancing band of the target (${seen})`).toBe(true);
    expect(mm2.stderr.match(/rebalance \w+: sent \d+ lamports privately to MM1/g)?.length ?? 0, "MM2 rebalanced").toBeGreaterThanOrEqual(2);
    await mm1.stop();
    await mm2.stop();
  }, 3_600_000);

  it("T5 top-up: SOL sent to MM1's wallet becomes private balance in shields of at most 1 SOL, the maximum move rises; SOL at one hot wallet is spread", async () => {
    const [mm1, mm2] = await pair("t5", { shield: 500_000_000n, hot: 200_000_000n, env: { MM_TOPUP_SPACING_S: "2", MM_MAX_MOVE_LAMPORTS: "5000000000" } });
    const before = await maxMove(mm1);
    expect(before).toBe(200_000_000n);
    await airdrop(mm1.sweepTo, 2_500_000_000n);
    expect(await until(async () => (await maxMove(mm1)) >= 1_150_000_000n, 600_000, 2_000), "the published maximum is 40% of the new inventory").toBe(true);
    const shields = [...mm1.stderr.matchAll(/top-up: shielded (\d+) lamports/g)].map((match) => BigInt(match[1]!));
    expect(shields.length, "several shields").toBeGreaterThanOrEqual(3);
    expect(shields.every((amount) => amount <= SOL_1), "each within the per-shield cap").toBe(true);

    await airdrop(mm2.hotWallets[0]!, SOL_1);
    const spread = async () => {
      const held = await Promise.all(mm2.hotWallets.map((wallet) => chain.balance(wallet)));
      return held.reduce((a, b) => (b > a ? b : a)) - held.reduce((a, b) => (b < a ? b : a));
    };
    expect(await until(async () => (await spread()) < 300_000_000n, 300_000, 2_000), "MM2 spreads it across its hot wallets").toBe(true);
    await mm1.stop();
    await mm2.stop();
  }, 1_800_000);
});
