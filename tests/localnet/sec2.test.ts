// SEC2 on localnet: the pair's net worth across a move (A), the circuit breaker (B, C, D) and the hourly cap (E).
// MM1 and MM2 are peers, so each market maker's breaker sees the pair's combined net worth.

import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyPairSignerFromBytes, generateKeyPairSigner, lamports, type Address } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_VAULT_CONFIG, RelayClient, connect, type B2Connection } from "b2-core";
import { Chain, entryAmounts, planParts, startMove, type MoveDeps } from "b2-settlement-client";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const DEADLINES = { entryRefund: 300n, entryLateClaim: 3_000n, exitRefund: 150n, exitLateClaim: 3_000n };
const SOL_1 = 1_000_000_000n;
const FEES = 30_000_000n;
const ADMIN = randomBytes(16).toString("hex");
const PEER = randomBytes(16).toString("hex");
const BREAKER = { MM_BREAKER_DROP_LAMPORTS: SOL_1.toString(), MM_BREAKER_CHECK_MS: "3000", MM_ADMIN_TOKEN: ADMIN, MM_PEER_SECRET: PEER };

let conn: B2Connection;
let chain: Chain;
let work: string;
let relay: LocalnetRelay;
let mm1: MmProcess;
let mm2: MmProcess;
const extra: MmProcess[] = [];

const destination = async () => (await generateKeyPairSigner()).address;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

function deps(extraDeps: Partial<MoveDeps> = {}): MoveDeps {
  return { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500, lockCommitment: "confirmed", ...extraDeps };
}

/** A market maker's own net worth plus what its owner took out, from its peer route. */
async function worthOf(mm: MmProcess): Promise<bigint> {
  const raw = JSON.stringify({ rpc: 1 });
  const response = await fetch(`${mm.url}/internal/worth`, { method: "POST", headers: { "content-type": "application/json", "x-mm-peer": createHmac("sha256", PEER).update(raw).digest("hex") }, body: raw });
  const body = (await response.json()) as { worth: string; withdrawn: string };
  return BigInt(body.worth) + BigInt(body.withdrawn);
}

const pairWorth = async () => (await worthOf(mm1)) + (await worthOf(mm2));

async function alerts(mm: MmProcess): Promise<string[]> {
  return ((await (await fetch(`${mm.url}/alerts`)).json()) as { alerts: { kind: string }[] }).alerts.map((alert) => alert.kind);
}

async function quoteStatus(mm: MmProcess, side: "entry" | "exit", amount = 200_000_000n): Promise<number> {
  const response = await fetch(`${mm.url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: randomBytes(32).toString("hex"), side, amount: amount.toString() }) });
  await response.body?.cancel();
  return response.status;
}

async function status(mm: MmProcess, session: string): Promise<Record<string, unknown>> {
  return (await (await fetch(`${mm.url}/status?session=${session}`)).json()) as Record<string, unknown>;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 240_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await pause(500);
  }
}

/** Sends `amount` from one of MM2's hot wallets to a stranger: a loss, as a defect or a thief would cause. */
async function steal(amount: bigint): Promise<void> {
  const keys = JSON.parse(await readFile(join(work, "mm2", "hot-wallets.json"), "utf8")) as number[][];
  const wallet = await createKeyPairSignerFromBytes(Uint8Array.from(keys[0]!));
  await chain.transfer(wallet, await destination(), amount);
}

const admin = (mm: MmProcess, path: string, body: Record<string, unknown> = {}) =>
  fetch(`${mm.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` }, body: JSON.stringify(body) });

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-sec2-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  const [port1, port2] = [await freePort(), await freePort()];
  mm1 = await createMm(work, { name: "mm1", role: "entry", port: port1, shield: 6n * SOL_1, deadlines: DEADLINES, env: { ...BREAKER, MM_PEER_URL: `http://127.0.0.1:${port2}` } });
  mm2 = await createMm(work, { name: "mm2", role: "exit", port: port2, deadlines: DEADLINES, env: { ...BREAKER, MM_PEER_URL: `http://127.0.0.1:${port1}` } });
}, 600_000);

afterAll(async () => {
  for (const mm of [mm1, mm2, ...extra]) await mm?.stop().catch(() => undefined);
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("SEC2", () => {
  it("A: the pair's net worth stays within fees across a whole move, mid-flight included", async () => {
    const before = await pairWorth();
    const mid: bigint[] = [];
    const onEvent: MoveDeps["onEvent"] = (event) => {
      if (event.type === "deposit-seen") void pairWorth().then((worth) => mid.push(worth));
    };
    const started = await startMove({ amount: 300_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps({ onEvent }));
    mid.push(await pairWorth());
    const from = await generateKeyPairSigner();
    await airdrop(from.address, SOL_1);
    await chain.transfer(from, started.depositAddress, 300_000_000n);
    const running = started.move.run();
    await waitFor(async () => (await fetch(`${mm2.url}/status?session=${started.move.sessionId("exit", 0)}`)).ok && Boolean((await status(mm2, started.move.sessionId("exit", 0)))["funded"]), "J' funded", 300_000);
    mid.push(await pairWorth());
    await running;
    await waitFor(async () => (await status(mm1, started.move.sessionId("entry")))["state"] === "swept", "J swept");
    const after = await pairWorth();
    console.log(`[sec2] net worth: before ${before}, mid ${mid.join(" / ")}, after ${after}`);
    for (const worth of mid) {
      // Never below by more than fees; above by at most a part while a claim is being recorded (counted twice for a moment).
      expect(before - worth).toBeLessThan(FEES);
      expect(worth - before).toBeLessThan(300_000_000n);
    }
    expect(after - before < FEES && before - after < FEES).toBe(true);
  }, 900_000);

  it("B: a 2 SOL loss trips the breaker within two checks; both stop quoting; an in-flight session still completes", async () => {
    const to = await destination();
    const started = await startMove({ amount: 200_000_000n, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
    const from = await generateKeyPairSigner();
    await airdrop(from.address, SOL_1);
    await chain.transfer(from, started.depositAddress, 200_000_000n);
    const running = started.move.run();
    // In flight: every exit part quoted and its J' funded. (A part not yet quoted waits for the ack; its value stays in the user's note.)
    const last = planParts(started.move.params.seed, entryAmounts(200_000_000n).value, "fast").length - 1;
    await waitFor(async () => {
      const response = await fetch(`${mm2.url}/status?session=${started.move.sessionId("exit", last)}`);
      return response.ok && Boolean(((await response.json()) as Record<string, unknown>)["funded"]);
    }, "the last exit part funded", 300_000);
    await steal(2n * SOL_1);
    const stolenAt = Date.now();
    await waitFor(async () => (await alerts(mm1)).includes("breaker_tripped") && (await alerts(mm2)).includes("breaker_tripped"), "both tripped", 60_000);
    console.log(`[sec2] tripped ${Date.now() - stolenAt} ms after the loss`);
    expect(Date.now() - stolenAt).toBeLessThan(3 * 3_000 + 20_000);
    expect(await quoteStatus(mm1, "entry")).toBe(503);
    expect(await quoteStatus(mm2, "exit")).toBe(503);
    await running;
    expect(await chain.balance(to)).toBeGreaterThan(0n);
  }, 900_000);

  it("D: after a trip and a restart quoting stays off; a plain resume refuses and says why; resume --ack-breaker works", async () => {
    await mm1.restart();
    await mm2.restart();
    expect(await quoteStatus(mm1, "entry")).toBe(503);
    expect(await quoteStatus(mm2, "exit")).toBe(503);
    expect(await alerts(mm2)).toContain("breaker_tripped");
    const refused = await mm2.tool("mm.ts", ["resume"], { MM_URL: mm2.url, MM_ADMIN_TOKEN: ADMIN }).then(
      () => "",
      (error: unknown) => String(error),
    );
    expect(refused).toMatch(/circuit breaker tripped/);
    expect(refused).toMatch(/--ack-breaker/);
    expect(await quoteStatus(mm2, "exit")).toBe(503);
    for (const mm of [mm1, mm2]) expect(await mm.tool("mm.ts", ["resume", "--ack-breaker"], { MM_URL: mm.url, MM_ADMIN_TOKEN: ADMIN })).toContain("paused=false");
    expect(await quoteStatus(mm1, "entry")).toBe(200);
    expect(await quoteStatus(mm2, "exit")).toBe(200);
    expect(await alerts(mm1)).not.toContain("breaker_tripped");
  }, 600_000);

  it("C: a 0.2 SOL drift, an owner withdraw of 5 SOL and an owner top-up do not trip it", async () => {
    await pause(10_000);
    await steal(200_000_000n);
    await pause(12_000);
    expect(await alerts(mm2)).not.toContain("breaker_tripped");
    expect((await admin(mm2, "/admin/pause")).status).toBe(200);
    const withdrawn = await admin(mm2, "/admin/withdraw", { to: await destination(), amount: (5n * SOL_1).toString() });
    expect(withdrawn.status).toBe(200);
    expect((await admin(mm2, "/admin/resume")).status).toBe(200);
    await pause(12_000);
    expect(await alerts(mm1)).not.toContain("breaker_tripped");
    expect(await alerts(mm2)).not.toContain("breaker_tripped");
    await airdrop(mm2.hotWallets[1]!, 5n * SOL_1);
    await pause(12_000);
    expect(await alerts(mm2)).not.toContain("breaker_tripped");
    expect(await quoteStatus(mm2, "exit")).toBe(200);
  }, 600_000);

  it("E: the hourly cap refuses the session that would exceed it, publishes busy, and frees up as sessions leave the window", async () => {
    const capped = await createMm(work, { name: "mm1e", role: "entry", shield: 2n * SOL_1, deadlines: DEADLINES, env: { MM_MAX_HOURLY_LAMPORTS: "400000000", MM_HOURLY_WINDOW_MS: "40000" } });
    extra.push(capped);
    const terms = async () => (await (await fetch(`${capped.url}/config`)).json()) as { maxMoveLamports: string; reason?: string };
    expect(await quoteStatus(capped, "entry")).toBe(200);
    expect(BigInt((await terms()).maxMoveLamports)).toBe(200_000_000n);
    expect(await quoteStatus(capped, "entry")).toBe(200);
    expect(await terms()).toMatchObject({ maxMoveLamports: "0", reason: "busy" });
    const firstAt = Date.now();
    const refused = await fetch(`${capped.url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: randomBytes(32).toString("hex"), side: "entry", amount: "100000000" }) });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("busy");
    await pause(Math.max(0, firstAt + 42_000 - Date.now()));
    expect((await terms()).reason).toBeUndefined();
    expect(await quoteStatus(capped, "entry")).toBe(200);
    await capped.stop();
  }, 300_000);
});
