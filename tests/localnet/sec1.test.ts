// SEC1 on localnet: the market makers against a hostile client. For every case the market makers' combined
// value (MM1's private balance, swept SOL and fee payer; MM2's hot wallets, private balance and fee payer)
// may not drop by more than fees. Plus the second RPC (C), the unfunded cap and one-per-client rule (D),
// sweep-excess (E) and the watchdog (F). Deadlines are scaled down: T1 = 40 slots, T2 = 3,000 slots.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSigner, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, RelayClient, SOL, connect, endpointsFromEnv, type B2Connection } from "b2-core";
import { Chain, MarketMakerError, Move, resolveCode, startMove, type MoveDeps } from "b2-settlement-client";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
// The exit T1 outlasts the user's lock reaching finalized (about 32 slots), which J' funding waits for.
const DEADLINES = { entryRefund: 40n, entryLateClaim: 3_000n, exitRefund: 150n, exitLateClaim: 400n };
const SOL_1 = 1_000_000_000n;
const FEES = 30_000_000n;
const ADMIN = randomBytes(16).toString("hex");

let conn: B2Connection;
let chain: Chain;
let work: string;
let relay: LocalnetRelay;
let mm1: MmProcess;
let mm2: MmProcess;
const extra: MmProcess[] = [];
const servers: Server[] = [];

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

async function funder(amount: bigint): Promise<KeyPairSigner> {
  const signer = await generateKeyPairSigner();
  await airdrop(signer.address, amount + SOL_1);
  return signer;
}

const destination = async () => (await generateKeyPairSigner()).address;

/** Deps for a client; `client` (an IP) goes in X-Forwarded-For, as Caddy would add it. */
function deps(client?: string, extraDeps: Partial<MoveDeps> = {}): MoveDeps {
  const fetcher: typeof fetch = (input, init) => fetch(input, client ? { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), "x-forwarded-for": client } } : init);
  return { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), fetch: fetcher, pollMs: 500, lockCommitment: "confirmed", ...extraDeps };
}

async function privateSol(mm: MmProcess): Promise<bigint> {
  const mnemonic = (await readFile(join(work, mm.name, "mnemonic"), "utf8")).trim();
  const wallet = await B2Wallet.open({ mnemonic, connection: conn, store: new MemoryStateStore() });
  try {
    await wallet.syncAll();
    return (await wallet.balances()).find((entry) => entry.asset === SOL)?.amount ?? 0n;
  } finally {
    wallet.destroy();
  }
}

/** The pair's combined value: what either market maker could pay out or has collected. */
async function combined(): Promise<bigint> {
  const balances = await Promise.all([mm1.feePayer, mm1.sweepTo, mm2.feePayer, ...mm2.hotWallets].map((address) => chain.balance(address)));
  return balances.reduce((a, b) => a + b, 0n) + (await privateSol(mm1)) + (await privateSol(mm2));
}

async function status(mm: MmProcess, session: string): Promise<Record<string, unknown>> {
  return (await (await fetch(`${mm.url}/status?session=${session}`)).json()) as Record<string, unknown>;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 240_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const entrySession = (started: { move: { sessionId(side: "entry" | "exit", part?: number): string } }) => started.move.sessionId("entry");

/** A loopback RPC that forwards to localnet but never sees balances or finalized signatures: a second RPC that disagrees. */
async function blindRpc(): Promise<string> {
  const upstream = endpointsFromEnv().solanaRpcUrl;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id: unknown; method: string };
    const reply = (result: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    if (body.method === "getBalance") return reply({ context: { slot: 1 }, value: 0 });
    if (body.method === "getSignatureStatuses") return reply({ context: { slot: 1 }, value: [null] });
    const forwarded = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    response.writeHead(forwarded.status, { "content-type": "application/json" }).end(await forwarded.text());
  });
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${port}`;
}

/** A loopback RPC whose slot never advances (an abandoned client never sees its refund come due); `close` makes it fail, ending the client. */
async function frozenSlotRpc(): Promise<{ url: string; close(): void }> {
  const upstream = endpointsFromEnv().solanaRpcUrl;
  let closed = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id: unknown; method: string };
    if (closed) return response.writeHead(503).end();
    if (body.method === "getSlot") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: 1 }));
    const forwarded = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    response.writeHead(forwarded.status, { "content-type": "application/json" }).end(await forwarded.text());
  });
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${port}`, close: () => (closed = true) };
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-sec1-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  mm1 = await createMm(work, { name: "mm1", role: "entry", shield: 6n * SOL_1, deadlines: DEADLINES, env: { MM_ADMIN_TOKEN: ADMIN } });
  mm2 = await createMm(work, { name: "mm2", role: "exit", deadlines: DEADLINES, env: { MM_ADMIN_TOKEN: ADMIN } });
}, 600_000);

afterAll(async () => {
  for (const mm of [mm1, mm2, ...extra]) await mm?.stop().catch(() => undefined);
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("SEC1 A: a hostile client never costs the market makers more than fees", () => {
  it("never funds: the lock is refunded at T1", async () => {
    const before = await combined();
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
    await waitFor(async () => (await status(mm1, entrySession(started)))["state"] === "refunded", "refund at T1");
    expect(before - (await combined())).toBeLessThan(FEES);
  }, 600_000);

  it("funds the wrong amount: refunded, and the client sweeps its payment back", async () => {
    const before = await combined();
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
    const from = await funder(200_000_000n);
    await chain.transfer(from, started.depositAddress, 150_000_000n);
    await started.move.run();
    expect((await status(mm1, entrySession(started)))["state"]).toBe("refunded");
    expect(before - (await combined())).toBeLessThan(FEES);
  }, 600_000);

  it("funds late (after the refund): the market maker keeps its lock, the client gets its payment back", async () => {
    const before = await combined();
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
    await waitFor(async () => (await status(mm1, entrySession(started)))["state"] === "refunded", "refund at T1");
    const from = await funder(200_000_000n);
    const funded = await chain.balance(from.address);
    await chain.transfer(from, started.depositAddress, 200_000_000n);
    await started.move.run();
    expect(funded - (await chain.balance(from.address))).toBeLessThan(FEES);
    expect(before - (await combined())).toBeLessThan(FEES);
  }, 600_000);

  it("funds, claims, then replays the session and reuses the code: nothing more is paid", async () => {
    const before = await combined();
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
    const from = await funder(200_000_000n);
    await chain.transfer(from, started.depositAddress, 200_000_000n);
    await started.move.run();
    const id = entrySession(started);
    const opening = (await status(mm1, id))["opening"];
    const post = (path: string, body: unknown) => fetch(`${mm1.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((response) => response.json() as Promise<Record<string, unknown>>);
    expect((await post("/lock", { sessionId: id }))["opening"]).toEqual(opening);
    expect((await post("/authorize", { sessionId: id }))["code"]).toBeDefined();
    const after = await combined();
    // The pair earned its spreads on the move; replays added nothing to pay.
    expect(before - after).toBeLessThan(FEES);
  }, 900_000);

  it("sends a malformed proof: the session is refused", async () => {
    const id = randomBytes(32).toString("hex");
    await fetch(`${mm1.url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: id, side: "entry", amount: "200000000" }) });
    const response = await fetch(`${mm1.url}/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: id, userShareEd: "00".repeat(32), userShareBj: "00".repeat(32), userKey: "00".repeat(32), proof: "00".repeat(64), lockViewingSecret: "00".repeat(32) }) });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe("bad_share");
  });

  it("D: funds, claims the entry, withholds the exit code and refunds between T1 and T2: the client gets its note back, J' is recovered", async () => {
    const before = await combined();
    const refunded: number[] = [];
    const onEvent: MoveDeps["onEvent"] = (event) => {
      if (event.type === "part-refunded") refunded.push(event.part);
    };
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps(undefined, { withholdExitCode: true, onEvent }));
    const from = await funder(200_000_000n);
    await chain.transfer(from, started.depositAddress, 200_000_000n);
    await started.move.run();
    expect(refunded).toContain(0);
    const exitId = started.move.sessionId("exit", 0);
    await waitFor(async () => (await status(mm2, exitId))["state"] === "recovered", "J' recovered from the refund's reveal");
    expect(before - (await combined())).toBeLessThan(FEES);
  }, 900_000);

  it("a market maker restart in the middle (after the lock, before the payment): the move completes", async () => {
    // T1 long enough to outlast the restart.
    const longer = { MM_ENTRY_REFUND_SLOTS: "600" };
    await mm1.restart(longer);
    try {
      const before = await combined();
      const to = await destination();
      const started = await startMove({ amount: 200_000_000n, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
      await mm1.kill("SIGKILL");
      await mm1.start(longer);
      const from = await funder(200_000_000n);
      await chain.transfer(from, started.depositAddress, 200_000_000n);
      await started.move.run();
      expect(await chain.balance(to)).toBeGreaterThan(0n);
      expect(before - (await combined())).toBeLessThan(FEES);
    } finally {
      await mm1.restart();
    }
  }, 900_000);

  it("market maker restarts after the deposit (before the code) and after the exit lock (before J' is funded): the move completes", async () => {
    const longer = { MM_ENTRY_REFUND_SLOTS: "600" };
    await mm1.restart(longer);
    try {
      const before = await combined();
      const to = await destination();
      const restarts: Promise<void>[] = [];
      const fetcher: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        if (String(input) === `${mm2.url}/lock` && restarts.length === 1) restarts.push(mm2.kill("SIGKILL").then(() => mm2.start()));
        return response;
      };
      const onEvent: MoveDeps["onEvent"] = (event) => {
        if (event.type === "deposit-seen" && restarts.length === 0) restarts.push(mm1.kill("SIGKILL").then(() => mm1.start(longer)));
      };
      const started = await startMove({ amount: 200_000_000n, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps(undefined, { fetch: fetcher, onEvent }));
      const from = await funder(200_000_000n);
      await chain.transfer(from, started.depositAddress, 200_000_000n);
      await started.move.run();
      await Promise.all(restarts);
      expect(restarts.length).toBe(2);
      expect(await chain.balance(to)).toBeGreaterThan(0n);
      expect(before - (await combined())).toBeLessThan(FEES);
    } finally {
      await mm1.restart();
    }
  }, 900_000);

  it("A + B: abandons after the exit market maker has paid J' (no code, no refund): it late-claims after T2, and the resumed client receives J'", async () => {
    const before = await combined();
    const frozen = await frozenSlotRpc();
    const exitConn = await connect({ endpoints: { ...endpointsFromEnv(), solanaRpcUrl: frozen.url } });
    const to = await destination();
    const started = await startMove({ amount: 200_000_000n, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps(undefined, { exitConn, withholdExitCode: true }));
    const from = await funder(200_000_000n);
    await chain.transfer(from, started.depositAddress, 200_000_000n);
    const abandoned = started.move.run().catch(() => undefined);
    const exitId = started.move.sessionId("exit", 0);
    try {
      await waitFor(async () => (await status(mm2, exitId))["state"] === "funded", "J' funded");
      // A: late-claimed after T2, and the pair is down by fees only.
      await waitFor(async () => (await status(mm2, exitId))["state"] === "claimed", "the late claim after T2", 600_000);
      expect(before - (await combined())).toBeLessThan(FEES);
    } finally {
      frozen.close();
      await abandoned;
    }
    // B: the client comes back and sweeps J' to the destination with m from the late claim's reveal.
    const delivered: bigint[] = [];
    await new Move(await resolveCode(started.code, { entryMm: mm1.url, exitMm: mm2.url }), deps(undefined, { onEvent: (event) => void (event.type === "part-delivered" && delivered.push(event.amount)) })).run();
    expect(delivered.length).toBeGreaterThan(0);
    expect(await chain.balance(to)).toBeGreaterThan(0n);
  }, 1_200_000);

  it("C: an exit market maker that did not fund J' never late-claims; the resumed client refunds past T1", async () => {
    const unfunded = await createMm(work, { name: "mm2c", role: "exit", deadlines: DEADLINES, env: { MM_TEST_MISBEHAVE: "neverFund" } });
    extra.push(unfunded);
    const frozen = await frozenSlotRpc();
    const exitConn = await connect({ endpoints: { ...endpointsFromEnv(), solanaRpcUrl: frozen.url } });
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: unfunded.url }, deps(undefined, { exitConn }));
    const from = await funder(200_000_000n);
    await chain.transfer(from, started.depositAddress, 200_000_000n);
    const abandoned = started.move.run().catch(() => undefined);
    const exitId = started.move.sessionId("exit", 0);
    try {
      await waitFor(async () => (await status(unfunded, exitId))["state"] === "locked", "the exit lock accepted");
      const locked = await chain.slot();
      await waitFor(async () => (await chain.slot()) > locked + DEADLINES.exitLateClaim + 60n, "past T2", 600_000);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      expect((await status(unfunded, exitId))["state"], "no late claim without funding J'").toBe("locked");
    } finally {
      frozen.close();
      await abandoned;
    }
    const refunded: number[] = [];
    await new Move(await resolveCode(started.code, { entryMm: mm1.url, exitMm: unfunded.url }), deps(undefined, { onEvent: (event) => void (event.type === "part-refunded" && refunded.push(event.part)) })).run();
    expect(refunded).toContain(0);
    await unfunded.stop();
  }, 1_200_000);

  it("a market maker offline past T1, then restarted: it refunds before serving", async () => {
    const before = await combined();
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
    const refundSlot = BigInt(started.deadlineSlot);
    await mm1.stop();
    await waitFor(async () => (await chain.slot()) > refundSlot + 5n, "past T1");
    await mm1.start();
    expect((await status(mm1, entrySession(started)))["state"], "settled on start, before the first request").toBe("refunded");
    expect(before - (await combined())).toBeLessThan(FEES);
  }, 600_000);
});

describe("SEC1 C/D/E/F", () => {
  it("C: a payment the second RPC does not see finalized gets no authorization code", async () => {
    const blind = await createMm(work, { name: "mm1c", role: "entry", shield: 2n * SOL_1, deadlines: DEADLINES, env: { MM_RPC_URL_2: await blindRpc() } });
    extra.push(blind);
    const started = await startMove({ amount: 200_000_000n, destination: await destination(), level: "fast", entryMm: blind.url, exitMm: mm2.url }, deps());
    const from = await funder(200_000_000n);
    await chain.transfer(from, started.depositAddress, 200_000_000n);
    await waitFor(async () => (await chain.balance(started.depositAddress, "finalized")) >= 200_000_000n, "finalized on the first RPC");
    for (let i = 0; i < 10; i++) {
      const response = await fetch(`${blind.url}/authorize`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: entrySession(started) }) });
      expect(response.status, "no code while the second RPC disagrees").toBe(409);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    await blind.stop();
  }, 600_000);

  it("D: the one-unfunded-per-client rule and the unfunded cap refuse the session that would exceed them", async () => {
    // T1 long enough that the first lock is still unfunded (not yet refunded) for the later attempts.
    const capped = await createMm(work, { name: "mm1d", role: "entry", shield: 3n * SOL_1, deadlines: { ...DEADLINES, entryRefund: 1_500n }, env: { MM_TRUST_PROXY: "1", MM_MAX_UNFUNDED_LAMPORTS: "300000000" } });
    extra.push(capped);
    const start = (client: string) => startMove({ amount: 200_000_000n, destination: "11111111111111111111111111111112" as Address, level: "fast", entryMm: capped.url, exitMm: mm2.url }, deps(client));
    await start("203.0.113.1");
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(start("203.0.113.1")).rejects.toSatisfy((error) => error instanceof MarketMakerError && error.code === "one_unfunded_per_client");
    }
    await expect(start("203.0.113.2")).rejects.toSatisfy((error) => error instanceof MarketMakerError && error.code === "over_unfunded_cap");
    await capped.stop();
  }, 600_000);

  it("E: sweep-excess moves exactly the excess and refuses when nothing is above the target", async () => {
    const held = (await Promise.all(mm2.hotWallets.map((address) => chain.balance(address)))).reduce((a, b) => a + b, 0n);
    await mm2.restart({ MM_HOT_TARGET_LAMPORTS: (held - SOL_1).toString() });
    const owner = await destination();
    const out = await mm2.tool("mm.ts", ["sweep-excess", "--to", owner], { MM_URL: mm2.url, MM_ADMIN_TOKEN: ADMIN });
    expect(out).toContain(`excess ${SOL_1}`);
    expect(await chain.balance(owner)).toBe(SOL_1);
    const again = await fetch(`${mm2.url}/admin/sweep-excess`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` }, body: JSON.stringify({ to: owner }) });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toBe("nothing_above_target");
    await mm2.restart();
  }, 600_000);

  it("F: /alerts lists kinds only; a stopped watcher raises watcher_stuck; mm:status prints both", async () => {
    const healthy = (await (await fetch(`${mm1.url}/alerts`)).json()) as { alerts: { kind: string }[] };
    expect(Array.isArray(healthy.alerts)).toBe(true);
    expect(JSON.stringify(healthy)).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
    const stuck = await createMm(work, { name: "mm1f", role: "entry", shield: 1n * SOL_1, deadlines: DEADLINES, env: { MM_TEST_MISBEHAVE: "stopWatcher", MM_POLL_MS: "200" } });
    extra.push(stuck);
    await waitFor(async () => ((await (await fetch(`${stuck.url}/alerts`)).json()) as { alerts: { kind: string }[] }).alerts.some((alert) => alert.kind === "watcher_stuck"), "watcher_stuck", 60_000);
    const printed = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", "./scripts/resolve-ts.mjs", "scripts/mm-status.ts"], { env: { ...process.env, MM1_URL: stuck.url, MM2_URL: mm2.url }, encoding: "utf8" }).stdout;
    expect(printed).toContain("MM1 (entry)");
    expect(printed).toContain("watcher_stuck");
    expect(printed).toContain("MM2 (exit)");
    await stuck.stop();
  }, 300_000);
});
