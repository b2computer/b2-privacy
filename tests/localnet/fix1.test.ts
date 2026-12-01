// FIX1 on localnet: MM2 payout broadcast (B, C) and automatic exit-refund retry + resume (D, E).

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_VAULT_CONFIG, RelayClient, connect, endpointsFromEnv, type B2Connection } from "b2-core";
import { Chain, Move, resolveCode, startMove, transferInstruction, type MoveDeps, type MoveEvent } from "b2-settlement-client";
import { createMm, freePort, type MmProcess } from "../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../scripts/localnet-relay.ts";

const config = DEFAULT_VAULT_CONFIG;
const DEADLINES = { entryRefund: 40n, entryLateClaim: 3_000n, exitRefund: 150n, exitLateClaim: 3_000n };
const SOL_1 = 1_000_000_000n;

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

function deps(extraDeps: Partial<MoveDeps> = {}): MoveDeps {
  return { entryConn: conn, exitConn: conn, config, relay: new RelayClient(relay.url), pollMs: 500, lockCommitment: "confirmed", ...extraDeps };
}

async function status(mm: MmProcess, session: string): Promise<Record<string, unknown>> {
  return (await (await fetch(`${mm.url}/status?session=${session}`)).json()) as Record<string, unknown>;
}

async function waitFor(check: () => Promise<boolean>, what: string, ms = 300_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** A loopback RPC proxy that forwards to localnet and records every JSON-RPC method called through it. */
async function recordingRpc(): Promise<{ url: string; methods: string[] }> {
  const upstream = endpointsFromEnv().solanaRpcUrl;
  const methods: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    try {
      const parsed = JSON.parse(raw || "{}") as { method?: string } | { method?: string }[];
      for (const call of Array.isArray(parsed) ? parsed : [parsed]) if (call.method) methods.push(call.method);
    } catch {
      // ignore
    }
    const forwarded = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    response.writeHead(forwarded.status, { "content-type": "application/json" }).end(await forwarded.text());
  });
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${port}`, methods };
}

beforeAll(async () => {
  conn = await connect();
  chain = new Chain(conn, config);
  work = await mkdtemp(join(tmpdir(), "b2-fix1-"));
  relay = await startRelay({ port: await freePort(), limits: GENEROUS_LIMITS });
  mm1 = await createMm(work, { name: "mm1", role: "entry", shield: 6n * SOL_1, deadlines: DEADLINES });
  mm2 = await createMm(work, { name: "mm2", role: "exit", deadlines: DEADLINES });
}, 600_000);

afterAll(async () => {
  for (const mm of [mm1, mm2, ...extra]) await mm?.stop().catch(() => undefined);
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  await relay?.stop();
  await rm(work, { recursive: true, force: true });
});

describe("FIX1: MM2 payout broadcast and exit-refund retries", () => {
  it("B + C: full move broadcasts payout through MM2 with zero sendTransaction on the client exit RPC; MM2 refuses transactions not spending the session's J'", async () => {
    const exitProxy = await recordingRpc();
    const exitConn = await connect({ endpoints: { ...endpointsFromEnv(), solanaRpcUrl: exitProxy.url } });
    const broadcasts: string[] = [];
    const spyingFetch: typeof fetch = (input, init) => {
      if (String(input).endsWith("/broadcast")) broadcasts.push(String(input));
      return fetch(input, init);
    };
    const to = await destination();
    const started = await startMove({ amount: 200_000_000n, destination: to, level: "fast", entryMm: mm1.url, exitMm: mm2.url }, deps({ exitConn, fetch: spyingFetch }));
    await chain.transfer(await funder(200_000_000n), started.depositAddress, 200_000_000n);
    await started.move.run();

    // B: payout landed, broadcast went through MM2, and client's exit RPC saw NO sendTransaction.
    expect(await chain.balance(to)).toBeGreaterThan(190_000_000n);
    expect(broadcasts.length).toBeGreaterThan(0);
    expect(exitProxy.methods).not.toContain("sendTransaction");

    // C: MM2 refuses a valid signed transfer that spends an unrelated wallet instead of the session's J'.
    const exitSession = started.move.sessionId("exit", 0);
    const stranger = await funder(50_000_000n);
    const wrongDest = await destination();
    const { value: lifetime } = await conn.client.solanaRpc.getLatestBlockhash().send();
    const wrongTx = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (draft) => setTransactionMessageFeePayerSigner(stranger, draft),
        (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
        (draft) => appendTransactionMessageInstructions([transferInstruction(stranger, wrongDest, 10_000_000n)], draft),
      ),
    );
    const refused = await fetch(`${mm2.url}/broadcast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: exitSession, transaction: getBase64EncodedWireTransaction(wrongTx) }),
    });
    expect(refused.status).toBe(400);

    // Also refuse garbage bytes and unknown session.
    const garbage = await fetch(`${mm2.url}/broadcast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: exitSession, transaction: "AAAA" }),
    });
    expect(garbage.status).toBe(400);
    const unknown = await fetch(`${mm2.url}/broadcast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: randomBytes(32).toString("hex"), transaction: getBase64EncodedWireTransaction(wrongTx) }),
    });
    expect(unknown.status).toBe(404);
  }, 900_000);

  it("D: an exit part that MM2 fails to fund is refunded and automatically retried, and the move completes", async () => {
    const flaky = await createMm(work, { name: "mm2d", role: "exit", deadlines: { ...DEADLINES, exitRefund: 60n }, env: { MM_TEST_MISBEHAVE: "neverFund" } });
    extra.push(flaky);
    const to = await destination();
    const events: MoveEvent[] = [];
    let healed = false;
    const onEvent = (event: MoveEvent) => {
      events.push(event);
      // As soon as attempt 0 refunds and the client begins retrying, restart MM2 normally so attempt 1 succeeds.
      if (event.type === "part-retrying" && !healed) {
        healed = true;
        void flaky.restart({ MM_TEST_MISBEHAVE: "" });
      }
    };
    const started = await startMove({ amount: 200_000_000n, destination: to, level: "fast", entryMm: mm1.url, exitMm: flaky.url }, deps({ onEvent }));
    await chain.transfer(await funder(200_000_000n), started.depositAddress, 200_000_000n);
    await started.move.run();

    expect(events.some((event) => event.type === "part-retrying")).toBe(true);
    expect(events.some((event) => event.type === "part-delivered")).toBe(true);
    expect(await chain.balance(to)).toBeGreaterThan(190_000_000n);
    await flaky.stop();
  }, 900_000);

  it("E: after a restart with a refund note left over, resume finds and retries it", async () => {
    const flaky = await createMm(work, { name: "mm2e", role: "exit", deadlines: { ...DEADLINES, exitRefund: 60n }, env: { MM_TEST_MISBEHAVE: "neverFund" } });
    extra.push(flaky);
    const to = await destination();
    const firstEvents: MoveEvent[] = [];
    // First client gives up after 1 attempt, leaving the refund note unspent on chain (simulating crash/stop after refund).
    const started = await startMove({ amount: 200_000_000n, destination: to, level: "fast", entryMm: mm1.url, exitMm: flaky.url }, deps({ maxExitAttempts: 1, onEvent: (event) => firstEvents.push(event) }));
    await chain.transfer(await funder(200_000_000n), started.depositAddress, 200_000_000n);
    await started.move.run();
    expect(firstEvents.some((event) => event.type === "part-refunded")).toBe(true);
    expect(await chain.balance(to)).toBe(0n);

    // MM2 recovers; a fresh client resumes from the transfer code alone, finds the refund note, and completes delivery.
    await flaky.restart({ MM_TEST_MISBEHAVE: "" });
    const resumeEvents: MoveEvent[] = [];
    const resumed = new Move(await resolveCode(started.code, { entryMm: mm1.url, exitMm: flaky.url }), deps({ onEvent: (event) => resumeEvents.push(event) }));
    await resumed.run();
    expect(resumeEvents.some((event) => event.type === "part-delivered")).toBe(true);
    expect(await chain.balance(to)).toBeGreaterThan(190_000_000n);
    await waitFor(async () => (await status(flaky, started.move.sessionId("exit", 0)))["state"] === "closed", "attempt 0 closed");
    await flaky.stop();
  }, 900_000);
});
