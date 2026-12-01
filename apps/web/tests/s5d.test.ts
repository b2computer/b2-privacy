// Milestone S5d: "Send privately" starts fast. The web app's RPC is a proxy
// that takes 2 requests per second (429 above) and fails one request in five
// (a 503 or a dropped connection); the pool state comes from the snapshot and
// the delta feed; the entry lock is checked in its own transaction.
//
//   T1  a fast move completes; "Get deposit address" answers within 10 s of the click
//   T2  meanwhile the entry RPC gets no getSignaturesForAddress and at most 5 requests
//   T3  a lock with a wrong commitment, a wrong value or a failed transaction is refused: no deposit address

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { address as toAddress, generateKeyPairSigner, lamports } from "@solana/kit";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, connect, endpointsFromEnv, generateMnemonic, type B2Connection } from "b2-core";
import { startMove } from "b2-settlement-client";
import { rpcOver, runFeed, type FeedBucket } from "../../feed/src/feed.ts";
import { startLocalnetMms, type LocalnetMms } from "../../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../../scripts/localnet-relay.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "s5d-web");
const PORT = 5173;
const RELAY_PORT = 8791;
const PROXY_PORT = 8897;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const PROXY = `http://127.0.0.1:${PROXY_PORT}`;
const LAMPORTS = 1_000_000_000n;
// Long enough for a client at 2 requests per second with failures to see each J' funded before its refund time.
const DEADLINES = { entryRefund: 600n, entryLateClaim: 1200n, exitRefund: 600n };

interface ProxyRequest {
  readonly at: number;
  readonly methods: readonly string[];
  readonly targets: readonly string[];
  readonly outcome: "forwarded" | "429" | "503" | "dropped";
}

const run = {
  conn: undefined as unknown as B2Connection,
  relay: undefined as unknown as LocalnetRelay,
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  proxy: undefined as unknown as Server,
  mms: undefined as unknown as LocalnetMms,
  dist: join(WORK, "dist"),
  requests: [] as ProxyRequest[],
};

/** The localnet RPC behind a limit of `rps` requests per second (429 above it) that fails every fifth request it admits. */
function startProxy(rps: number): Promise<Server> {
  const target = endpointsFromEnv().solanaRpcUrl;
  let tokens = rps;
  let refilled = Date.now();
  let admitted = 0;
  const server = createServer((request, response) => {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": request.headers["access-control-request-headers"] ?? "content-type" };
    if (request.method === "OPTIONS") {
      response.writeHead(204, cors).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let methods: string[] = [];
      let targets: string[] = [];
      try {
        const parsed = JSON.parse(body) as { method: string; params?: unknown[] } | { method: string; params?: unknown[] }[];
        const list = Array.isArray(parsed) ? parsed : [parsed];
        methods = list.map((entry) => entry.method);
        targets = list.map((entry) => (typeof entry.params?.[0] === "string" ? entry.params[0] : ""));
      } catch {
        methods = ["?"];
      }
      const now = Date.now();
      tokens = Math.min(rps, tokens + ((now - refilled) / 1000) * rps);
      refilled = now;
      const record = (outcome: ProxyRequest["outcome"]) => run.requests.push({ at: now, methods, targets, outcome });
      if (tokens < 1) {
        record("429");
        response.writeHead(429, { ...cors, "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 429, message: "Too many requests" } }));
        return;
      }
      tokens -= 1;
      admitted += 1;
      if (admitted % 5 === 0) {
        if (admitted % 10 === 0) {
          record("dropped");
          request.socket.destroy();
        } else {
          record("503");
          response.writeHead(503, cors).end();
        }
        return;
      }
      record("forwarded");
      void fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body }).then(
        async (answer) => response.writeHead(answer.status, { ...cors, "content-type": "application/json" }).end(Buffer.from(await answer.arrayBuffer())),
        () => response.writeHead(502, cors).end(),
      );
    });
  });
  return new Promise((resolve) => server.listen(PROXY_PORT, "127.0.0.1", () => resolve(server)));
}

/** A directory as the feed's R2 bucket: keys are paths under it. */
function folderBucket(root: string): FeedBucket {
  return {
    get: async (key) => {
      const bytes = await readFile(join(root, key)).catch(() => undefined);
      return bytes ? { arrayBuffer: async () => new Uint8Array(bytes).buffer as ArrayBuffer } : null;
    },
    put: async (key, value) => {
      await mkdir(join(root, key, ".."), { recursive: true });
      await writeFile(join(root, key), value);
    },
  };
}

/** The feed run until it holds the tree's newest transaction (it reads at finalized). */
async function feedUpToTip(): Promise<void> {
  const url = endpointsFromEnv().solanaRpcUrl;
  const [newest] = await run.conn.client.solanaRpc.getSignaturesForAddress(run.conn.client.tree, { limit: 1, commitment: "confirmed" }).send();
  for (let attempt = 0; attempt < 120; attempt++) {
    const manifest = await runFeed({ FEED: folderBucket(run.dist), FEED_RPC_URL: url, FEED_TREE: run.conn.client.tree }, Date.now(), rpcOver(url));
    if (manifest?.cursor.signature === newest!.signature) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("the feed did not reach the tree's newest transaction");
}

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function open(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await run.browser.newContext();
  const page = await context.newPage();
  await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
  return { context, page };
}

/** Fills the form (Fast) and waits for its quote; returns "Receiver gets" (SOL). */
async function fillForm(page: Page, amount: string, to: string): Promise<string> {
  await tid(page, "move-amount").fill(amount);
  await tid(page, "move-to").fill(to);
  await tid(page, "move-level-fast").click();
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 120_000 });
  return (await tid(page, "move-quote-receiver").getAttribute("data-exact")) ?? "";
}

/** Clicks "Get deposit address"; the transfer code screen (the deposit address is known) or the busy notice. */
async function getDeposit(page: Page): Promise<"code" | "busy"> {
  await tid(page, "move-get-deposit").click();
  const outcome = await page.waitForFunction(() => {
    const code = document.querySelector<HTMLElement>('[data-testid="screen-move-code"]');
    const busy = document.querySelector<HTMLElement>('[data-testid="move-busy"]');
    if (code && !code.hidden) return "code";
    if (busy && !busy.hidden) return "busy";
    return false;
  }, null, { timeout: 300_000, polling: 100 });
  return (await outcome.jsonValue()) as "code" | "busy";
}

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  run.conn = await connect();
  // T3's faulty locks are never funded: no unfunded cap here (SEC1 tests it).
  run.mms = await startLocalnetMms(join(WORK, "mm"), { entryPort: 9801, exitPort: 9802, deadlines: DEADLINES, shield: 4n * LAMPORTS, env: { MM_MAX_UNFUNDED_LAMPORTS: String(100n * LAMPORTS) } });
  run.relay = await startRelay({ port: RELAY_PORT, limits: GENEROUS_LIMITS });
  // The release snapshot of this localnet's tree, and the delta feed after it, as on mainnet.
  const exporter = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
  await exporter.syncAll();
  const web = await exporter.exportWebSnapshot();
  exporter.destroy();
  const snapshot = join(WORK, "snapshot.bin.gz");
  const packed = gzipSync(web.bytes);
  await writeFile(snapshot, packed);
  const result = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", run.dist, "--relay", RELAY, "--snapshot", snapshot, "--rpc", PROXY, "--rpc-rps", "2"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0) throw new Error("build:web failed");
  await mkdir(join(run.dist, "feed"), { recursive: true });
  await writeFile(join(run.dist, "feed", "base.json"), JSON.stringify({ sha256: createHash("sha256").update(packed).digest("hex"), slot: Number(web.finalizedSlot), signature: web.lastSignature }));
  await feedUpToTip();
  run.proxy = await startProxy(2);
  run.server = await serveApp(run.dist, { port: PORT });
  run.browser = await chromium.launch();
}, 900_000);

afterAll(async () => {
  await run.browser?.close();
  await run.server?.close();
  await new Promise((resolve) => (run.proxy ? run.proxy.close(resolve) : resolve(undefined)));
  await run.mms?.stop();
  await run.relay?.stop();
});

describe("S5d: Send privately starts fast", () => {
  it("T1 + T2: through a slow, failing RPC, the deposit address within 10 s of the click from at most 5 entry requests, and the fast move completes", async () => {
    const { context, page } = await open();
    // The screen opened: the pool state loads from the snapshot and the feed in the background.
    const poolDeadline = Date.now() + 300_000;
    while (Date.now() < poolDeadline) {
      const state = await page.evaluate(async () => {
        const answer = await (window as unknown as { b2: { syncStatus(): Promise<{ value: { movePool?: string } }> } }).b2.syncStatus();
        return answer.value.movePool;
      });
      if (state === "ready") break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const to = (await generateKeyPairSigner()).address;
    const receiver = await fillForm(page, "0.2", to);
    const from = run.requests.length;
    const clicked = Date.now();
    expect(await getDeposit(page)).toBe("code");
    const elapsed = Date.now() - clicked;
    const during = run.requests.slice(from);
    console.log(`[s5d] deposit address after ${elapsed} ms; entry RPC requests meanwhile: ${JSON.stringify(during.map((entry) => `${entry.methods.join("+")}:${entry.outcome}`))}`);
    expect(elapsed, "click to deposit address").toBeLessThanOrEqual(10_000);
    expect(during.flatMap((entry) => entry.methods)).not.toContain("getSignaturesForAddress");
    expect(during.length, "entry RPC requests during Get deposit address").toBeLessThanOrEqual(5);
    expect(run.requests.some((entry) => entry.outcome !== "forwarded"), "the proxy refused or failed some requests").toBe(true);

    await tid(page, "move-code-saved").check();
    await tid(page, "move-code-continue").click();
    await tid(page, "screen-move-deposit").waitFor({ state: "visible", timeout: 60_000 });
    const j = ((await tid(page, "move-deposit-address").textContent()) ?? "").trim();
    await tid(page, "move-pay").click();
    await tid(page, "move-done").waitFor({ state: "visible", timeout: 900_000 });
    expect(await tid(page, "move-step").textContent()).toBe("Delivered");
    const [whole = "0", frac = ""] = receiver.split(".");
    expect(BigInt((await run.conn.client.solanaRpc.getBalance(to, { commitment: "confirmed" }).send()).value)).toBe(BigInt(`${whole}${frac.padEnd(9, "0")}`));
    expect(BigInt((await run.conn.client.solanaRpc.getBalance(toAddress(j)).send()).value)).toBe(0n);
    console.log(`[s5d] proxy outcomes over the run: ${JSON.stringify(Object.fromEntries(["forwarded", "429", "503", "dropped"].map((outcome) => [outcome, run.requests.filter((entry) => entry.outcome === outcome).length])))}`);
    await context.close();
  }, 1_200_000);

  it("T3: a lock with a wrong commitment, a wrong value or a failed transaction gives no deposit address", async () => {
    const feePayer = await generateKeyPairSigner();
    await run.conn.client.confirmTransaction(await run.conn.client.solanaRpc.requestAirdrop(feePayer.address, lamports(LAMPORTS)).send());
    const cases = [
      ["lockChainTerms", /holds no note with the quoted terms and value/],
      ["lockChainValue", /holds no note with the quoted terms and value/],
      ["lockFailedTx", /the entry lock's transaction failed/],
    ] as const;
    try {
      for (const [fault, reason] of cases) {
        await run.mms.entry.restart({ MM_TEST_MISBEHAVE: fault });
        // The client refuses it, for that reason.
        await expect(
          startMove({ amount: 200_000_000n, destination: (await generateKeyPairSigner()).address, level: "fast", entryMm: run.mms.entryUrl, exitMm: run.mms.exitUrl }, { entryConn: run.conn, exitConn: run.conn, config: DEFAULT_VAULT_CONFIG, feePayer }),
          fault,
        ).rejects.toThrow(reason);
        // The web app shows no deposit address.
        const { context, page } = await open();
        await fillForm(page, "0.2", (await generateKeyPairSigner()).address);
        expect(await getDeposit(page), fault).toBe("busy");
        expect(await tid(page, "screen-move-code").isHidden()).toBe(true);
        expect(await tid(page, "screen-move-deposit").isHidden()).toBe(true);
        expect(((await tid(page, "move-deposit-address").textContent()) ?? "").trim()).toBe("");
        await context.close();
      }
    } finally {
      await run.mms.entry.restart();
    }
  }, 900_000);
});
