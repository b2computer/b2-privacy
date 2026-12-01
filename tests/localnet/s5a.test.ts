// Milestone S5a on localnet: the config admin, the relay path, separate RPCs
// for the two sides, crash safety of the market maker processes, sessions
// sealed at rest, and the market makers' limits.

import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_VAULT_CONFIG, RelayClient, connect, endpointsFromEnv, sendVaultInstruction, vaultClaim, vaultConfigPda, vaultInitConfigInstruction, vaultProgramDataAddress, type B2Connection } from "b2-core";
import { Chain, derive, entryAmounts, exitAmounts, fieldOf, planParts, startMove, type FeeRelay, type Level, type MoveDeps, type MoveEvent } from "b2-settlement-client";
import { localnetUpgradeAuthority } from "../../scripts/localnet-keys.ts";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const DEADLINES = { entryRefund: 40n, entryLateClaim: 80n, exitRefund: 150n };
const SOL_1 = 1_000_000_000n;
const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

let conn: B2Connection;
let chain: Chain;
let work: string;
let relay: LocalnetRelay;
let mm1: MmProcess;
let mm2: MmProcess;
const extra: MmProcess[] = [];
const servers: Server[] = [];
/** Every request to and answer from MM1 and MM2, for the at-rest check. */
const traffic: { url: string; request: string; response: string }[] = [];

async function airdrop(to: Address, amount: bigint): Promise<void> {
  await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send());
}

async function funder(amount: bigint): Promise<KeyPairSigner> {
  const signer = await generateKeyPairSigner();
  await airdrop(signer.address, amount + SOL_1);
  return signer;
}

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

const recordingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  const text = await response.clone().text();
  traffic.push({ url: String(input), request: String(init?.body ?? ""), response: text });
  return response;
};

function deps(extraDeps: Partial<MoveDeps> = {}, events: MoveEvent[] = []): MoveDeps {
  return { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), fetch: recordingFetch, pollMs: 500, onEvent: (event) => events.push(event), ...extraDeps };
}

/** J' of each exit part, from MM2's /status. */
async function exitAddresses(seed: Uint8Array, parts: number): Promise<Address[]> {
  const out: Address[] = [];
  for (let index = 0; index < parts; index++) {
    const url = `${mm2.url}/status?session=${hexOf(derive(seed, "session-exit", index))}`;
    let status: { address: Address } | undefined;
    for (let attempt = 0; !status; attempt++) {
      status = await fetch(url).then((response) => response.json() as Promise<{ address: Address }>, (error: unknown) => {
        if (attempt > 120) throw error;
        return new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 500));
      });
    }
    out.push(status.address);
  }
  return out;
}

async function signatureCount(account: Address): Promise<number> {
  return (await conn.client.solanaRpc.getSignaturesForAddress(account, { commitment: "confirmed" }).send()).length;
}

async function rawTreasury(): Promise<string> {
  const { value } = await conn.client.solanaRpc.getAccountInfo(await vaultConfigPda(config.programId), { encoding: "base64", commitment: "confirmed" }).send();
  return Buffer.from(value!.data[0], "base64").subarray(8, 40).toString("hex");
}

/** An HTTP pass-through to the localnet RPC that keeps every request body. */
async function recordingRpc(): Promise<{ url: string; bodies: string[] }> {
  const target = endpointsFromEnv().solanaRpcUrl;
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    bodies.push(body);
    try {
      const upstream = await fetch(target, { method: request.method ?? "POST", headers: { "content-type": "application/json" }, ...(body ? { body } : {}) });
      response.writeHead(upstream.status, { "content-type": "application/json" }).end(await upstream.text());
    } catch {
      response.writeHead(502).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, bodies };
}

/** Whether an RPC request body names `account`: in base58, or as raw bytes inside a transaction it carries. */
function names(body: string, account: Address): boolean {
  if (body.includes(account)) return true;
  const raw = Buffer.from(getAddressEncoder().encode(account));
  try {
    const parsed = JSON.parse(body) as { method?: string; params?: unknown[] } | { method?: string; params?: unknown[] }[];
    for (const call of Array.isArray(parsed) ? parsed : [parsed]) {
      if (call.method === "sendTransaction" || call.method === "simulateTransaction") {
        const wire = call.params?.[0];
        if (typeof wire === "string" && Buffer.from(wire, "base64").includes(raw)) return true;
      }
    }
  } catch {
    // not JSON-RPC
  }
  return false;
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-s5a-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  mm1 = await createMm(work, { name: "mm1", role: "entry", shield: 6n * SOL_1, deadlines: DEADLINES });
  mm2 = await createMm(work, { name: "mm2", role: "exit", deadlines: DEADLINES });
}, 600_000);

afterAll(async () => {
  for (const mm of [mm1, mm2, ...extra]) await mm?.stop().catch(() => undefined);
  await relay?.stop();
  for (const server of servers) server.close();
  await rm(work, { recursive: true, force: true });
});

describe("S5a: mainnet readiness on localnet", () => {
  it("T1 config admin: only the upgrade authority (from ProgramData) sets the treasury owner", async () => {
    const authority = await localnetUpgradeAuthority();
    const programData = await conn.client.solanaRpc.getAccountInfo(await vaultProgramDataAddress(config.programId), { encoding: "base64", commitment: "confirmed" }).send();
    const header = Buffer.from(programData.value!.data[0], "base64").subarray(0, 45);
    expect(programData.value!.owner).toBe("BPFLoaderUpgradeab1e11111111111111111111111");
    expect(header.readUInt32LE(0)).toBe(3);
    expect(header[12]).toBe(1);
    expect(header.subarray(13, 45).equals(Buffer.from(getAddressEncoder().encode(authority.address)))).toBe(true);

    const original = await rawTreasury();
    const other = await generateKeyPairSigner();
    await airdrop(other.address, SOL_1);
    if ((await conn.client.solanaRpc.getBalance(authority.address).send()).value < 100_000_000n) await airdrop(authority.address, SOL_1);
    const elsewhere = await vaultClaim(config, fieldOf(crypto.getRandomValues(new Uint8Array(32))));

    await expect(sendVaultInstruction(conn, other, await vaultInitConfigInstruction(config.programId, other, elsewhere))).rejects.toThrow();
    expect(await rawTreasury()).toBe(original);

    await sendVaultInstruction(conn, authority, await vaultInitConfigInstruction(config.programId, authority, elsewhere));
    expect(await rawTreasury()).toBe(hexOf(elsewhere));
    await sendVaultInstruction(conn, authority, await vaultInitConfigInstruction(config.programId, authority, Buffer.from(original, "hex")));
    expect(await rawTreasury()).toBe(original);

    await expect(sendVaultInstruction(conn, other, await vaultInitConfigInstruction(config.programId, other, elsewhere))).rejects.toThrow();
    expect(await rawTreasury()).toBe(original);
  });

  it("T2 relay path: every client vault transaction of a fast move goes through the relay; the relay still answers 503 and 429", async () => {
    const submitted: Signature[] = [];
    const inner = new RelayClient(relay.url);
    const recording: FeeRelay = {
      info: () => inner.info(),
      submit: async (transaction) => {
        const signature = await inner.submit(transaction);
        submitted.push(signature);
        return signature;
      },
    };
    const amount = 200_000_000n;
    const seed = seedWithParts(amount, "fast", 2);
    const to = (await generateKeyPairSigner()).address;
    const events: MoveEvent[] = [];
    const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url, seed }, deps({ relay: recording }, events));
    await chain.transfer(await funder(amount), started.depositAddress, amount);
    await started.move.run();
    expect(events.at(-1)?.type).toBe("done");
    const parts = planParts(seed, entryAmounts(amount).value, "fast");
    expect(await chain.balance(to)).toBe(parts.reduce((sum, part) => sum + exitAmounts(part.value).payout, 0n));
    // The entry claim and one exit lock per part; each paid by the relay's fee payer.
    expect(submitted).toHaveLength(1 + parts.length);
    for (const signature of submitted) {
      const tx = await conn.client.solanaRpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 1 as never, encoding: "json" }).send();
      expect((tx!.transaction.message as unknown as { accountKeys: string[] }).accountKeys[0]).toBe(relay.feePayer);
    }

    // A relay whose fee payer is below its floor (503) and that takes one submission per hour (429).
    const limited = await startRelay({ port: await freePort(), limits: { RELAY_IP_LIMIT_PER_HOUR: "1", RELAY_MIN_BALANCE_LAMPORTS: "100000000000000000" }, fund: false });
    try {
      const { value: lifetime } = await conn.client.solanaRpc.getLatestBlockhash().send();
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (draft) => setTransactionMessageFeePayerSigner(createNoopSigner(limited.feePayer), draft),
        (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
        (draft) => appendTransactionMessageInstructions([{ programAddress: config.programId, accounts: [], data: Uint8Array.of(255) }], draft),
      );
      const wire = getBase64EncodedWireTransaction(compileTransaction(message));
      const submit = () => fetch(`${limited.url}/v1/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: wire }) });
      const first = await submit();
      expect([first.status, ((await first.json()) as { error: string }).error]).toEqual([503, "relay_unavailable"]);
      const second = await submit();
      expect([second.status, ((await second.json()) as { error: string }).error]).toEqual([429, "rate_limited"]);
    } finally {
      await limited.stop();
    }
  });

  it("T3 RPC separation: the entry RPC never hears of J' or the destination, the exit RPC never of J or its funder", async () => {
    const entryRpc = await recordingRpc();
    const exitRpc = await recordingRpc();
    const local = endpointsFromEnv();
    const entryConn = await connect({ endpoints: { ...local, solanaRpcUrl: entryRpc.url } });
    const exitConn = await connect({ endpoints: { ...local, solanaRpcUrl: exitRpc.url } });
    const amount = 300_000_000n;
    const seed = seedWithParts(amount, "fast", 2);
    const to = (await generateKeyPairSigner()).address;
    const from = await funder(amount);
    const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url, seed }, deps({ entryConn, exitConn }));
    await chain.transfer(from, started.depositAddress, amount);
    await started.move.run();
    const exits = await exitAddresses(seed, 2);
    expect(entryRpc.bodies.length).toBeGreaterThan(0);
    expect(exitRpc.bodies.length).toBeGreaterThan(0);
    // Each side was asked about its own addresses...
    expect(entryRpc.bodies.some((body) => names(body, started.depositAddress))).toBe(true);
    expect(exitRpc.bodies.some((body) => names(body, to))).toBe(true);
    // ...and never about the other side's.
    for (const body of entryRpc.bodies) for (const account of [to, ...exits]) expect(names(body, account), `entry RPC named ${account}`).toBe(false);
    for (const body of exitRpc.bodies) for (const account of [started.depositAddress, from.address]) expect(names(body, account), `exit RPC named ${account}`).toBe(false);
  });

  it("T4 crash safety: SIGKILL after each persisted state of both services; every move completes or refunds, nothing paid twice", async () => {
    const plans: { entry?: string; exit?: string; mode?: "underfund" | "withholdExit" }[] = [
      { entry: "quoted", exit: "quoted" },
      { entry: "session", exit: "session" },
      { entry: "locked", exit: "locked" },
      { entry: "authorized", exit: "funded" },
      { entry: "swept", exit: "claimed" },
      { entry: "refunded", mode: "underfund" },
      { exit: "recovered", mode: "withholdExit" },
    ];
    for (const plan of plans) {
      const crashed: string[] = [];
      /** Restarts `mm` set to kill itself after persisting `state`; `done` settles once it did and was started again. */
      const arm = async (mm: MmProcess, state: string | undefined, side: string): Promise<{ done: Promise<void> }> => {
        await mm.restart(state ? { MM_TEST_CRASH_AT: state } : {});
        if (!state) return { done: Promise.resolve() };
        return {
          done: mm.exited().then(async (ended) => {
            expect(ended, `${side} ended by ${String(ended)}`).toBe("SIGKILL");
            crashed.push(`${side}:${state}`);
            await mm.start();
          }),
        };
      };
      const guards = [(await arm(mm1, plan.entry, "entry")).done, (await arm(mm2, plan.exit, "exit")).done];
      const amount = 100_000_000n;
      const seed = seedWithParts(amount, "fast", 1);
      const to = (await generateKeyPairSigner()).address;
      const from = await funder(amount);
      const events: MoveEvent[] = [];
      const started = await startMove({ amount, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url, seed }, deps(plan.mode === "withholdExit" ? { withholdExitCode: true } : {}, events));
      const deposit = plan.mode === "underfund" ? amount - 1_000_000n : amount;
      await chain.transfer(from, started.depositAddress, deposit);
      const before = await chain.balance(from.address);
      await started.move.run();
      const label = JSON.stringify(plan);
      await waitFor(async () => (await chain.balance(started.depositAddress)) === 0n, `${label}: J is emptied`);
      await Promise.race([Promise.all(guards), new Promise((_, reject) => setTimeout(() => reject(new Error(`${label}: a planned crash did not happen (${mm1.stderr.slice(-300)} | ${mm2.stderr.slice(-300)})`)), 120_000))]);
      if (plan.mode === "underfund") {
        expect(events.map((event) => event.type), label).toEqual(["entry-refunded", "done"]);
        expect(await chain.balance(from.address), label).toBe(before + deposit - 5_000n);
      } else if (plan.mode === "withholdExit") {
        expect(events.filter((event) => event.type === "part-refunded"), label).toHaveLength(1);
        const [jPrime] = await exitAddresses(seed, 1);
        await waitFor(async () => (await chain.balance(jPrime!)) === 0n, `${label}: MM2 recovers J'`);
        expect(await signatureCount(jPrime!), `${label}: J' funded once, recovered once`).toBe(2);
      } else {
        expect(events.at(-1)?.type, label).toBe("done");
        const payout = exitAmounts(planParts(seed, entryAmounts(amount).value, "fast")[0]!.value).payout;
        expect(await chain.balance(to), `${label}: delivered once`).toBe(payout);
        const [jPrime] = await exitAddresses(seed, 1);
        expect(await chain.balance(jPrime!), label).toBe(0n);
        expect(await signatureCount(jPrime!), `${label}: J' funded once, swept once`).toBe(2);
      }
      expect(await signatureCount(started.depositAddress), `${label}: J paid in once and out once`).toBe(2);
      expect(crashed.sort(), label).toEqual([plan.entry ? `entry:${plan.entry}` : undefined, plan.exit ? `exit:${plan.exit}` : undefined].filter((entry): entry is string => entry !== undefined).sort());
    }
    // The processes run on without the crash hook.
    await mm1.restart();
    await mm2.restart();
  });

  it("T5 at rest: no key share, authorization code or note opening in the SQLite files; no start without the key or the salt", async () => {
    const secrets = new Set<string>();
    for (const entry of traffic) {
      try {
        const request = JSON.parse(entry.request || "{}") as { lockViewingSecret?: string; opening?: { terms: Record<string, unknown> } };
        if (request.lockViewingSecret) secrets.add(request.lockViewingSecret);
        for (const value of Object.values(request.opening?.terms ?? {})) if (typeof value === "string" && value.length >= 64) secrets.add(value);
        const response = JSON.parse(entry.response || "{}") as { code?: string; opening?: { terms: Record<string, unknown> } };
        if (typeof response.code === "string") secrets.add(response.code);
        for (const value of Object.values(response.opening?.terms ?? {})) if (typeof value === "string" && value.length >= 64) secrets.add(value);
      } catch {
        // not JSON
      }
    }
    expect(secrets.size).toBeGreaterThan(20);
    for (const mm of [mm1, mm2]) {
      const files = [mm.dbPath, `${mm.dbPath}-wal`, `${mm.dbPath}-journal`];
      let scanned = 0;
      for (const file of files) {
        if (!(await stat(file).then(() => true, () => false))) continue;
        const bytes = await readFile(file);
        scanned += bytes.length;
        const text = bytes.toString("latin1");
        for (const value of secrets) expect(text.includes(value), `${mm.name}: a known value in plaintext`).toBe(false);
        for (const key of ['"opening"', '"lockViewingSecret"', '"rho"', '"code"', '"claimantShare"']) expect(text.includes(key), `${mm.name}: ${key}`).toBe(false);
      }
      expect(scanned).toBeGreaterThan(0);
    }
    await mm2.stop();
    await expect(mm2.start({ MM_DB_KEY: "" })).rejects.toThrow(/MM_DB_KEY is required/);
    await expect(mm2.start({ MM_IP_SALT: "" })).rejects.toThrow(/MM_IP_SALT is required/);
    await mm2.start();
  });

  it("T6 limits: 429 past the rate limit, the move cap and the in-flight cap at quote time, retention, CORS preflight", async () => {
    // 1 SOL of inventory: 40% (0.4 SOL) and 80% (0.8 SOL) are above the configured caps, which then apply.
    const capped = await createMm(work, {
      name: "capped",
      role: "entry",
      shield: 1_000_000_000n,
      env: { MM_RATE_LIMIT_PER_MINUTE: "6", MM_MAX_MOVE_LAMPORTS: "200000000", MM_MAX_IN_FLIGHT_LAMPORTS: "150000000", MM_RETENTION_DAYS: "0.00002" },
    });
    extra.push(capped);
    const quote = (amount: bigint, sessionId = hexOf(crypto.getRandomValues(new Uint8Array(32)))) =>
      fetch(`${capped.url}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, side: "entry", amount: amount.toString() }) });
    const preflight = await fetch(`${capped.url}/quote`, { method: "OPTIONS", headers: { origin: "http://127.0.0.1:5173", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    expect(preflight.headers.get("access-control-allow-headers")).toBe("content-type");

    const overMove = await quote(300_000_000n);
    expect([overMove.status, ((await overMove.json()) as { error: string }).error]).toEqual([400, "over_move_cap"]);
    const overInFlight = await quote(180_000_000n);
    expect([overInFlight.status, ((await overInFlight.json()) as { error: string }).error]).toEqual([409, "over_in_flight_cap"]);
    const sessionId = hexOf(crypto.getRandomValues(new Uint8Array(32)));
    expect((await quote(100_000_000n, sessionId)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const gone = await fetch(`${capped.url}/status?session=${sessionId}`);
    expect([gone.status, ((await gone.json()) as { error: string }).error]).toEqual([404, "no_session"]);
    const health = (await (await fetch(`${capped.url}/health`)).json()) as { role: string; inventory: string; lastWatch: number | null };
    expect(health).toEqual({ role: "entry", inventory: "enough", lastWatch: expect.any(Number), paused: false });
    expect((await fetch(`${capped.url}/config`)).status).toBe(200);
    const limited = await fetch(`${capped.url}/config`);
    expect([limited.status, ((await limited.json()) as { error: string }).error]).toEqual([429, "rate_limited"]);
    const terms = (await (await fetch(`${mm1.url}/config`)).json()) as Record<string, unknown>;
    expect(terms).toEqual({
      role: "entry",
      spreadBps: 7.5,
      minSpreadLamports: "150000",
      protocolFeeBps: 25,
      minMoveLamports: "10000000",
      maxMoveLamports: "1000000000",
      minPartPayoutLamports: "2000000",
      deadlines: { entryRefundSlots: "40", entryLateClaimSlots: "80", exitRefundSlots: "40" },
    });
    expect(((await (await fetch(`${mm1.url}/health`)).json()) as { inventory: string }).inventory).toBe("enough");
  });
});
