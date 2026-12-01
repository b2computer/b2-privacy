// Milestone S3 on localnet: the settlement client moving SOL privately
// through two market maker processes (apps/mm/src/main.ts) with separate
// keys, MM1 for entry and MM2 for exit; the client's vault transactions go
// through the fee relay. Deadlines are a few dozen slots.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSigner, lamports, type Address, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_VAULT_CONFIG, RelayClient, connect, readTreasuryOwner, type B2Connection } from "b2-core";
import { Chain, MarketMakerError, decodeCode, derive, entryAmounts, exitAmounts, planParts, resumeMove, startMove, type Clock, type Level, type MoveDeps, type MoveEvent } from "b2-settlement-client";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const DEADLINES = { entryRefund: 40n, entryLateClaim: 80n, exitRefund: 150n };
const SOL_1 = 1_000_000_000n;

let conn: B2Connection;
let chain: Chain;
let treasury: Uint8Array;
let work: string;
let relay: LocalnetRelay;
const requests: { url: string; body: string }[] = [];
const seen = { destinations: new Set<string>(), funders: new Set<string>(), entrySessions: new Set<string>(), js: new Set<string>(), hot: new Set<string>(), sweepTo: new Set<string>() };

let mm1: MmProcess;
let mm2: MmProcess;
const instances: MmProcess[] = [];

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

async function marketMaker(name: string, role: "entry" | "exit", shield = 0n, misbehave: string[] = []): Promise<MmProcess> {
  const instance = await createMm(work, { name, role, shield, deadlines: DEADLINES, ...(misbehave.length > 0 ? { env: { MM_TEST_MISBEHAVE: misbehave.join(",") } } : {}) });
  for (const wallet of role === "exit" ? instance.hotWallets : []) seen.hot.add(wallet);
  seen.sweepTo.add(instance.sweepTo);
  instances.push(instance);
  return instance;
}

/** The client's fetch, every request recorded. */
const recordingFetch: typeof fetch = async (input, init) => {
  requests.push({ url: String(input), body: String(init?.body ?? "") });
  if (process.env["S3_DEBUG"]) process.stdout.write(`[client] ${init?.method ?? "GET"} ${new URL(String(input)).pathname}\n`);
  return fetch(input, init);
};

function deps(extra: Partial<MoveDeps> = {}, events: MoveEvent[] = []): MoveDeps {
  return { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), fetch: recordingFetch, pollMs: 500, onEvent: (event) => {
    events.push(event);
    if (process.env["S3_DEBUG"]) process.stdout.write(`[event] ${JSON.stringify(event, (_, value) => (typeof value === "bigint" ? value.toString() : value))}\n`);
  }, onError: (error) => {
    if (process.env["S3_DEBUG"]) process.stdout.write(`[client error] ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}\n`);
  }, ...extra };
}

/** A user's public wallet that funds J. */
async function funder(amount: bigint): Promise<KeyPairSigner> {
  const signer = await generateKeyPairSigner();
  await airdrop(signer.address, amount + SOL_1);
  seen.funders.add(signer.address);
  return signer;
}

async function destination(): Promise<Address> {
  const address = (await generateKeyPairSigner()).address;
  seen.destinations.add(address);
  return address;
}

function remember(code: string, j: Address): void {
  seen.entrySessions.add(Buffer.from(derive(decodeCode(code).seed, "session-entry", 0)).toString("hex"));
  seen.js.add(j);
}

/** A seed whose plan for this amount and level has `parts` parts. */
function seedWithParts(amount: bigint, level: Level, parts: number): Uint8Array {
  for (;;) {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    if (planParts(seed, entryAmounts(amount).value, level).length === parts) return seed;
  }
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 240_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-s3-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  treasury = await readTreasuryOwner(conn, config);
  mm1 = await marketMaker("mm1", "entry", 8n * SOL_1);
  mm2 = await marketMaker("mm2", "exit");
}, 600_000);

afterAll(async () => {
  for (const instance of instances) await instance.stop().catch(() => undefined);
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("S3: market makers and the settlement client", () => {
  it("T1 fast: 0.5 SOL to a fresh destination; every balance as the formulas say, to the lamport", async () => {
    const amount = 500_000_000n;
    const to = await destination();
    const events: MoveEvent[] = [];
    const sweptBefore = await chain.balance(mm1.sweepTo);
    const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps({}, events));
    remember(started.move.longCode, started.depositAddress);
    expect(started.amount).toBe(amount);
    const from = await funder(amount);
    await chain.transfer(from, started.depositAddress, amount);
    await started.move.run();
    const seed = decodeCode(started.move.longCode).seed;
    const parts = planParts(seed, entryAmounts(amount).value, "fast");
    const payouts = parts.map((part) => exitAmounts(part.value).payout);
    expect(await chain.balance(to)).toBe(payouts.reduce((a, b) => a + b, 0n));
    expect(events.filter((event) => event.type === "part-delivered").map((event) => (event as { amount: bigint }).amount)).toEqual(payouts);
    for (const [index, part] of parts.entries()) {
      const fee = await chain.ownNote(derive(seed, "lock-view-exit", index), treasury);
      expect(fee?.amount, `treasury fee of part ${index}`).toBe(exitAmounts(part.value).fee);
    }
    await waitFor(async () => (await chain.balance(mm1.sweepTo)) === sweptBefore + amount - 5_000n, "MM1 sweeps J");
    expect(await chain.balance(started.depositAddress)).toBe(0n);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(["deposit-seen", "private", "done"]));
  });

  it("T2 standard with an injected clock: 3 parts at their scheduled times, from different MM2 wallets", async () => {
    const amount = 600_000_000n;
    const seed = seedWithParts(amount, "standard", 3);
    let now = Date.now();
    const clock: Clock = { now: () => now, sleepUntil: async (time) => void (now = Math.max(now, time)) };
    const events: MoveEvent[] = [];
    const to = await destination();
    const started = await startMove({ amount, destination: to, level: "standard", entryMm: mm1.url, exitMm: mm2.url, seed }, deps({ clock }, events));
    remember(started.move.longCode, started.depositAddress);
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    await started.move.run();
    const parts = planParts(seed, entryAmounts(amount).value, "standard");
    const delivered = events.filter((event) => event.type === "part-delivered") as Extract<MoveEvent, { type: "part-delivered" }>[];
    expect(delivered).toHaveLength(3);
    const startedAt = decodeCode(started.move.longCode).startedAt;
    delivered.forEach((event, index) => expect(event.at).toBeGreaterThanOrEqual(startedAt + parts[index]!.at));
    expect(new Set(delivered.map((event) => event.fundedBy)).size).toBe(3);
    expect(await chain.balance(to)).toBe(parts.map((part) => exitAmounts(part.value).payout).reduce((a, b) => a + b, 0n));
  });

  it("T3 entry underfunded: no authorization; MM1 refunds after T1; the client sweeps J back to its funder", async () => {
    const amount = 100_000_000n;
    const events: MoveEvent[] = [];
    const started = await startMove({ amount, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps({}, events));
    remember(started.move.longCode, started.depositAddress);
    const from = await funder(amount);
    await chain.transfer(from, started.depositAddress, amount - 1_000_000n);
    const before = await chain.balance(from.address);
    await started.move.run();
    expect(events.map((event) => event.type)).toEqual(["entry-refunded", "done"]);
    expect(await chain.balance(from.address)).toBe(before + amount - 1_000_000n - 5_000n);
    expect(await chain.balance(started.depositAddress)).toBe(0n);
  });

  it("T4 MM1 withholds w: the client LATE CLAIMs after T2 and the move completes", async () => {
    const withholding = await marketMaker("mm1w", "entry", 2n * SOL_1, ["withholdCode"]);
    const amount = 100_000_000n;
    const to = await destination();
    const events: MoveEvent[] = [];
    const started = await startMove({ amount, destination: to, level: "fast", entryMm: withholding.url, exitMm: mm2.url }, deps({}, events));
    remember(started.move.longCode, started.depositAddress);
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    await started.move.run();
    expect(events.at(-1)?.type).toBe("done");
    expect(await chain.balance(to)).toBeGreaterThan(0n);
    await waitFor(async () => (await chain.balance(started.depositAddress)) === 0n, "MM1 sweeps J after the late claim's reveal");
  });

  it("T5 resume: after funding, a fresh client with empty storage completes the move from the transfer code", async () => {
    const amount = 100_000_000n;
    const to = await destination();
    const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps());
    remember(started.move.longCode, started.depositAddress);
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    const events: MoveEvent[] = [];
    await resumeMove(started.move.longCode, deps({}, events)).run();
    expect(events.at(-1)?.type).toBe("done");
    const parts = planParts(decodeCode(started.move.longCode).seed, entryAmounts(amount).value, "fast");
    expect(await chain.balance(to)).toBe(parts.map((part) => exitAmounts(part.value).payout).reduce((a, b) => a + b, 0n));
  });

  it("T6 MM2 never funds J': the client refunds the exit lock after T1", async () => {
    const lazy = await marketMaker("mm2nf", "exit", 0n, ["neverFund"]);
    const amount = 100_000_000n;
    const events: MoveEvent[] = [];
    const started = await startMove({ amount, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: lazy.url, seed: seedWithParts(amount, "fast", 1) }, deps({}, events));
    remember(started.move.longCode, started.depositAddress);
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    await started.move.run();
    expect(events.filter((event) => event.type === "part-refunded")).toHaveLength(1);
    expect(events.some((event) => event.type === "part-delivered")).toBe(false);
  });

  it("T7 the client never sends w: it refunds after T1, and MM2 recovers J'", async () => {
    const amount = 100_000_000n;
    const events: MoveEvent[] = [];
    const seed = seedWithParts(amount, "fast", 1);
    const started = await startMove({ amount, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url, seed }, deps({ withholdExitCode: true }, events));
    remember(started.move.longCode, started.depositAddress);
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    await started.move.run();
    expect(events.filter((event) => event.type === "part-refunded")).toHaveLength(1);
    const exitSession = Buffer.from(derive(seed, "session-exit", 0)).toString("hex");
    const status = (await (await fetch(`${mm2.url}/status?session=${exitSession}`)).json()) as { address: Address };
    await waitFor(async () => (await chain.balance(status.address)) === 0n, "MM2 recovers J'");
  });

  it("T8 MM1 and MM2 restart once mid-move and the move still completes", async () => {
    const amount = 100_000_000n;
    const to = await destination();
    let restarted = { mm1: false, mm2: false };
    const restartingFetch: typeof fetch = async (input, init) => {
      const response = await recordingFetch(input, init);
      const url = String(input);
      if (!restarted.mm1 && url.startsWith(mm1.url) && url.endsWith("/lock")) {
        restarted = { ...restarted, mm1: true };
        await mm1.restart();
      } else if (!restarted.mm2 && url.startsWith(mm2.url) && url.endsWith("/lock")) {
        restarted = { ...restarted, mm2: true };
        await mm2.restart();
      }
      return response;
    };
    const events: MoveEvent[] = [];
    const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps({ fetch: restartingFetch }, events));
    remember(started.move.longCode, started.depositAddress);
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    await started.move.run();
    expect(restarted).toEqual({ mm1: true, mm2: true });
    expect(events.at(-1)?.type).toBe("done");
    await waitFor(async () => (await chain.balance(started.depositAddress)) === 0n, "the restarted MM1 sweeps J");
  });

  it("T9 the client refuses a wrong entry lock (value, keys, early T2, bad DLEQ); MM2 refuses a wrong exit lock", async () => {
    const rogue = await marketMaker("rogue", "entry", 3n * SOL_1);
    for (const fault of ["lockValue", "lockKeys", "earlyLateClaim", "badDleq"] as const) {
      await rogue.restart({ MM_TEST_MISBEHAVE: fault });
      await expect(startMove({ amount: 50_000_000n, destination: await destination(), level: "fast", entryMm: rogue.url, exitMm: mm2.url }, deps()), fault).rejects.toThrow();
    }
    const amount = 100_000_000n;
    const started = await startMove({ amount, destination: await destination(), level: "fast", entryMm: mm1.url, exitMm: mm2.url, seed: seedWithParts(amount, "fast", 1) }, deps({ corruptExitOpening: "fee" }));
    remember(started.move.longCode, started.depositAddress);
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    const refused = await started.move.run().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(MarketMakerError);
    expect((refused as MarketMakerError).code).toBe("bad_lock");
    const again = await resumeMove(started.move.longCode, deps({ corruptExitOpening: "value" })).run().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((again as MarketMakerError).code).toBe("bad_lock");
  });

  it("T10 split knowledge and wallet separation", () => {
    const toMm1 = requests.filter((request) => request.url.startsWith(mm1.url));
    const toMm2 = requests.filter((request) => request.url.startsWith(mm2.url));
    expect(toMm1.length).toBeGreaterThan(0);
    expect(toMm2.length).toBeGreaterThan(0);
    for (const request of toMm1) for (const value of seen.destinations) expect(request.body + request.url).not.toContain(value);
    for (const request of toMm2) {
      for (const value of [...seen.funders, ...seen.entrySessions]) expect(request.body + request.url).not.toContain(value);
    }
    const feePayers = new Set<string>([relay.feePayer, ...instances.map((instance) => instance.feePayer)]);
    for (const wallet of [...seen.funders, ...seen.hot, ...seen.js, ...seen.sweepTo, ...seen.destinations]) expect(feePayers.has(wallet), wallet).toBe(false);
  });
});
