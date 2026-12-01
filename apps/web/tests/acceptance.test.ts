// The web wallet's acceptance tests, in headless Chromium against the localnet
// build, the localnet stack and the relay under `wrangler dev`:
//
//   pnpm test:web   (the relay from apps/relay, or B2_RELAY_DIR)
//
// Never prints a phrase, key or RPC URL. Screenshots go to .cache/screens/web/
// (not committed); the recovery-phrase screen is never captured.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { decode as cborDecode } from "cborg";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { generateKeyPairSigner, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { B2Wallet, DEFAULT_VAULT_ARTIFACTS, MemoryStateStore, SOL, connect, endpointsFromEnv, generateMnemonic, parseShieldedTransactions, slip10Ed25519, type B2Connection, type RawTransactionRecord } from "b2-core";
import { rpcOver, runFeed, type FeedBucket, type Manifest } from "../../feed/src/feed.ts";
import { airdrop } from "../../../tests/helpers/chain.js";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "web-test");
const SHOTS = join(ROOT, ".cache", "screens", "web");
const PORT = 5173;
const RELAY_PORT = 8790;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const LAMPORTS = 1_000_000_000n;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly body: string;
}

const run = {
  conn: undefined as unknown as B2Connection,
  relay: undefined as unknown as ChildProcess,
  relayLogs: [] as string[],
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  dist: join(WORK, "localnet"),
  snapshot: join(WORK, "snapshot.bin.gz"),
  requests: [] as Seen[],
  a: undefined as unknown as { context: BrowserContext; page: Page; phrase: string; address: string; publicAddress: string },
  b: undefined as unknown as { context: BrowserContext; page: Page; address: string; publicAddress: string },
  shots: [] as string[],
  /** The snapshot the build pins, as the delta feed's base. */
  base: undefined as unknown as { sha256: string; slot: number; signature: string },
};

// ---- helpers ------------------------------------------------------------------------------

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function loaded(page: Page, screen: string): Promise<void> {
  await tid(page, `screen-${screen}`).waitFor({ state: "visible", timeout: 180_000 });
  await page.waitForFunction((id) => document.querySelector<HTMLElement>(`[data-testid="screen-${id}"]`)?.dataset["loaded"] === "true", screen, { timeout: 300_000 });
}

async function go(page: Page, screen: string): Promise<void> {
  await tid(page, `nav-${screen}`).click();
  await loaded(page, screen);
  await page.waitForTimeout(250);
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
  run.shots.push(`${name}.png`);
}

async function synced(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced" && document.querySelector(".big .num.syncing") === null, null, { timeout: 300_000 });
}

/** A new browser profile on the app, its requests (the engine's worker's too) recorded. */
/** Each profile's responses: their URLs and bytes received (bodies and headers). */
const received = new WeakMap<BrowserContext, { urls: string[]; bytes: number }>();

/** While set, the relay's submit answers 503 relay_unavailable and the count goes up (T5). */
const relayRefusal = { on: false, refused: 0 };

async function open(isolated = true): Promise<{ context: BrowserContext; page: Page }> {
  const context = await run.browser.newContext();
  // Routed before any page or worker exists: installing a route later waits on the app's workers, which may never answer.
  await context.route(`${RELAY}/v1/submit`, async (route) => {
    if (!relayRefusal.on || route.request().method() !== "POST") return route.continue();
    relayRefusal.refused++;
    await route.fulfill({ status: 503, contentType: "application/json", headers: { "access-control-allow-origin": ORIGIN }, body: JSON.stringify({ error: "relay_unavailable" }) });
  });
  const seen = { urls: [] as string[], bytes: 0 };
  received.set(context, seen);
  context.on("request", (request) => {
    if (/^https?:/.test(request.url())) run.requests.push({ url: request.url(), method: request.method(), body: request.postData() ?? "" });
  });
  context.on("requestfinished", (request) => {
    seen.urls.push(request.url());
    void request.sizes().then((sizes) => (seen.bytes += sizes.responseBodySize + sizes.responseHeadersSize), () => undefined);
  });
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(ORIGIN);
  if (isolated) expect(await page.evaluate(() => globalThis.crossOriginIsolated)).toBe(true);
  return { context, page };
}

/** With B2_WEB_PROVE_LOG set: each confirmed operation's proving times (S1 measurements), written there after the run. */
const proving: { operation: string; crossOriginIsolated: boolean; programMs: number; poolMs: number }[] = [];
const recording = new WeakSet<Page>();

async function recordProving(page: Page): Promise<void> {
  if (!process.env["B2_WEB_PROVE_LOG"] || recording.has(page)) return;
  recording.add(page);
  const isolated = await page.evaluate(() => globalThis.crossOriginIsolated);
  await page.exposeFunction("__s1Proving", (operation: string, programMs: number, poolMs: number) => void proving.push({ operation, crossOriginIsolated: isolated, programMs: Math.round(programMs), poolMs: Math.round(poolMs) }));
  await page.evaluate(() =>
    (window as unknown as { b2: { onEvent(listener: (event: Record<string, unknown>) => void): void } }).b2.onEvent((event) => {
      const ms = event["proveMs"] as { program: number; pool: number } | undefined;
      if (event["type"] === "operation" && event["phase"] === "confirmed" && ms) void (window as unknown as { __s1Proving(...args: unknown[]): Promise<void> }).__s1Proving(String(event["operation"]), ms.program, ms.pool);
    }),
  );
}

async function operation(page: Page, name: "shield" | "send" | "unshield", fill: () => Promise<void>, shots?: [string, string]): Promise<void> {
  await recordProving(page);
  await go(page, name);
  await fill();
  if (shots) await shot(page, shots[0]);
  await tid(page, `${name}-submit`).click();
  await page.waitForFunction((which) => !document.querySelector<HTMLElement>(`[data-done="${which}"]`)!.hidden || !document.querySelector<HTMLElement>('[data-testid="error"]')!.hidden, name, { timeout: 600_000 });
  if (await tid(page, "error").isVisible()) throw new Error(`${name}: ${await tid(page, "error").textContent()}`);
  if (shots) await shot(page, shots[1]);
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

async function readManifest(): Promise<Manifest> {
  return JSON.parse(await readFile(join(run.dist, "feed", "manifest.json"), "utf8")) as Manifest;
}

/** Runs the feed until it holds the tree's newest transaction (it reads at finalized, so this waits for finality). */
async function feedUpToTip(bucket: FeedBucket): Promise<void> {
  const url = endpointsFromEnv().solanaRpcUrl;
  const [newest] = await run.conn.client.solanaRpc.getSignaturesForAddress(run.conn.client.tree, { limit: 1, commitment: "confirmed" }).send();
  for (let attempt = 0; attempt < 120; attempt++) {
    const manifest = await runFeed({ FEED: bucket, FEED_RPC_URL: url, FEED_TREE: run.conn.client.tree }, Date.now(), rpcOver(url));
    if (manifest?.cursor.signature === newest!.signature) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("the feed did not reach the tree's newest transaction");
}

/** One more pool transaction: a fresh wallet shields 0.01 SOL. */
async function poolTransaction(): Promise<void> {
  const sponsor = await generateKeyPairSigner();
  const source = await generateKeyPairSigner();
  await airdrop(run.conn, sponsor.address, 2n * LAMPORTS);
  await airdrop(run.conn, source.address, LAMPORTS);
  const wallet = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, sponsor, store: new MemoryStateStore() });
  try {
    await wallet.shield({ from: source, asset: SOL, amount: 10_000_000n });
  } finally {
    wallet.destroy();
  }
}

/** The /feed/ requests of a profile: URL and every header. */
function feedRequests(context: BrowserContext): { url: string; headers: Record<string, string> }[] {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  context.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/feed/")) seen.push({ url: request.url(), headers: request.headers() });
  });
  return seen;
}

const sorted = (requests: { url: string; headers: Record<string, string> }[]) => requests.map((request) => JSON.stringify([request.url, Object.entries(request.headers).sort()])).sort();

/** Import wallet A from its recovery phrase: no password, Home at once. */
async function restoreInto(page: Page): Promise<void> {
  await loaded(page, "onboarding");
  await tid(page, "onboarding-restore").click();
  await tid(page, "import-secret").fill(run.a.phrase);
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="import-submit"]')!.disabled, null, { timeout: 60_000 });
  await tid(page, "import-submit").click();
  await loaded(page, "home");
  await synced(page);
}

/** One tap: Create, then "Save your private key": with `reveal`, its recovery phrase is read from the page; then Continue to wallet. */
async function createWallet(page: Page, reveal = false): Promise<string> {
  await loaded(page, "onboarding");
  await tid(page, "onboarding-create").click();
  await loaded(page, "save-key");
  let phrase = "";
  if (reveal) {
    await tid(page, "savekey-tab-phrase").click();
    await tid(page, "savekey-reveal-phrase").click();
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="savekey-phrase"]')?.dataset["revealed"] === "true", null, { timeout: 60_000 });
    phrase = ((await tid(page, "savekey-phrase").textContent()) ?? "").trim();
  }
  await tid(page, "savekey-saved").check();
  await tid(page, "savekey-continue").click();
  await loaded(page, "home");
  return phrase;
}

/** Wallet A restored in a fresh profile, its /feed/ requests recorded. */
async function restoreA(): Promise<{ context: BrowserContext; page: Page; requests: { url: string; headers: Record<string, string> }[] }> {
  const { context, page } = await open();
  const requests = feedRequests(context);
  await restoreInto(page);
  return { context, page, requests };
}

async function restoreState(page: Page): Promise<{ restore: { fromFeed: number; fromRpc: number; feed: unknown }; roots: unknown; balances: unknown; history: unknown }> {
  const status = await bridge<{ restore: { fromFeed: number; fromRpc: number; feed: unknown }; roots: unknown }>(page, "syncStatus");
  return { restore: status.restore, roots: status.roots, balances: await bridge<unknown>(page, "balances"), history: await bridge<unknown>(page, "history") };
}

/** Chunk `name` with one output commitment changed (in every instruction that carries it): its sha256 is new, its root is not on chain. */
async function forgedChunk(name: string): Promise<{ name: string; sha256: string; bytes: number; restore: () => Promise<void> }> {
  const lines = (await import("node:zlib")).gunzipSync(await readFile(join(run.dist, "feed", "chunks", name))).toString("utf8").split("\n").filter(Boolean);
  const base58 = { encode: getBase58Encoder(), decode: getBase58Decoder() };
  let changed = false;
  for (const [index, line] of lines.entries()) {
    const record = JSON.parse(line) as RawTransactionRecord & { ok?: boolean };
    if (record.version !== 2 || changed) continue;
    const [events] = await parseShieldedTransactions(run.conn, DEFAULT_VAULT_ARTIFACTS, [record]);
    const hash = events?.flatMap((event) => event.outputSlots)[0]?.outputContext.hash;
    if (!hash) continue;
    const swap = (data: string) => {
      const bytes = new Uint8Array(base58.encode.encode(data));
      for (let at = 0; at + 32 <= bytes.length; at++) {
        if (hash.every((byte: number, offset: number) => bytes[at + offset] === byte)) {
          bytes[at + 31] = bytes[at + 31]! ^ 1;
          changed = true;
        }
      }
      return base58.decode.decode(bytes);
    };
    const forged = { ...record, instructions: record.instructions.map((ix) => ({ ...ix, data: swap(ix.data) })), innerInstructions: record.innerInstructions.map((group) => ({ ...group, instructions: group.instructions.map((ix) => ({ ...ix, data: swap(ix.data) })) })) };
    lines[index] = JSON.stringify(forged);
  }
  expect(changed, "an output commitment was found and changed").toBe(true);
  const packed = gzipSync(Buffer.from(`${lines.join("\n")}\n`));
  const original = await readFile(join(run.dist, "feed", "chunks", name));
  await writeFile(join(run.dist, "feed", "chunks", name), packed);
  return { name, sha256: sha256(packed), bytes: packed.length, restore: () => writeFile(join(run.dist, "feed", "chunks", name), original) };
}

/** The review under an operation's form, once its fees are read: each value in lamports, and each text as `text:<name>`. */
async function review(page: Page, name: string): Promise<Record<string, bigint | string>> {
  await page.waitForFunction((which) => {
    const box = document.querySelector<HTMLElement>(`[data-review="${which}"]`);
    return box !== null && !box.hidden && box.querySelector<HTMLElement>("[data-review-total]")?.dataset["lamports"] !== undefined && box.querySelector("[data-review-network]")?.textContent !== "";
  }, name, { timeout: 120_000 });
  return page.evaluate((which) => {
    const box = document.querySelector<HTMLElement>(`[data-review="${which}"]`)!;
    const out: Record<string, string> = {};
    for (const key of ["amount", "pool", "network", "total"]) {
      const node = box.querySelector<HTMLElement>(`[data-review-${key}]`)!;
      out[key] = node.dataset["lamports"] ?? "";
      out[`text:${key}`] = node.textContent ?? "";
    }
    return out;
  }, name).then((values) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, key.startsWith("text:") || value === "" ? value : BigInt(value)])));
}

async function bridge<T>(page: Page, call: string, arg?: unknown): Promise<T> {
  const answer = await page.evaluate(([name, value]) => (window as unknown as { b2: Record<string, (arg?: unknown) => Promise<{ ok: boolean; value?: unknown; code?: string }>> }).b2[name as string]!(value), [call, arg] as const);
  if (!answer.ok) throw new Error(`${call}: ${answer.code}`);
  return answer.value as T;
}

async function serve(dir: string, isolation = true): Promise<void> {
  await run.server?.close();
  run.server = await serveApp(dir, { port: PORT, isolation });
}

function build(out: string, extra: string[], env: NodeJS.ProcessEnv = {}): void {
  const result = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", out, ...extra], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0) throw new Error(`build:web ${extra.join(" ")} failed`);
}

async function startRelay(): Promise<void> {
  const dir = process.env["B2_RELAY_DIR"] ?? join(ROOT, "apps", "relay");
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  const secret = [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
  const temp = await mkdtemp(join(tmpdir(), "b2-web-relay-"));
  const envFile = join(temp, "relay.env");
  await writeFile(envFile, `RELAY_KEYPAIR="${JSON.stringify(secret)}"\nRPC_URL="${endpointsFromEnv().solanaRpcUrl}"\nRELAY_IP_SALT="web-test-salt"\n`, { mode: 0o600 });
  const vault = /export const VAULT_PROGRAM_ID = address\("([^"]+)"\)/.exec(await readFile(join(ROOT, "packages", "core", "src", "vault", "vault.ts"), "utf8"))![1]!;
  const inspector = await new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
  run.relay = spawn(join(dir, "node_modules", ".bin", "wrangler"), ["dev", "--ip", "127.0.0.1", "--port", String(RELAY_PORT), "--inspector-port", String(inspector), "--persist-to", join(temp, "state"), "--env-file", envFile, "--show-interactive-dev-session=false", "--var", `VAULT_PROGRAM_ID:${vault}`], { cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const collect = (chunk: Buffer) => run.relayLogs.push(chunk.toString("utf8"));
  run.relay.stdout!.on("data", collect);
  run.relay.stderr!.on("data", collect);
  for (let attempt = 0; attempt < 240; attempt++) {
    const info = await fetch(`${RELAY}/v1/info`).then((response) => (response.ok ? (response.json() as Promise<{ feePayer: string }>) : undefined), () => undefined);
    if (info) {
      await airdrop(run.conn, info.feePayer as never, 10n * LAMPORTS);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`the relay did not start: ${run.relayLogs.join("").split("\n").slice(-12).join(" | ")}`);
}

/** The public account's secret key (m/44'/501'/0'/1'), as the desktop derives it. */
function publicSecret(phrase: string): Uint8Array {
  const seed = pbkdf2(sha512, new TextEncoder().encode(phrase.normalize("NFKD")), new TextEncoder().encode("mnemonic"), { c: 2048, dkLen: 64 });
  return slip10Ed25519(seed, [0x8000_0000 + 44, 0x8000_0000 + 501, 0x8000_0000, 0x8000_0001]);
}

// ---- setup --------------------------------------------------------------------------------

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  await rm(SHOTS, { recursive: true, force: true });
  await mkdir(SHOTS, { recursive: true });
  run.conn = await connect({ endpoints: endpointsFromEnv() });
  await startRelay();
  // A snapshot of this localnet's tree, bundled as the release snapshot is on mainnet.
  const exporter = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
  await exporter.syncAll();
  const web = await exporter.exportWebSnapshot();
  const packed = gzipSync(web.bytes);
  await writeFile(run.snapshot, packed);
  run.base = { sha256: sha256(packed), slot: Number(web.finalizedSlot), signature: web.lastSignature! };
  exporter.destroy();
  // The wallet's own build: Send privately off, so the wallet's entry is the first screen.
  build(run.dist, ["--relay", RELAY, "--snapshot", run.snapshot], { B2_SEND_PRIVATELY: "0" });
  await serve(run.dist);
  run.browser = await chromium.launch();
});

afterAll(async () => {
  if (process.env["B2_WEB_PROVE_LOG"]) await writeFile(process.env["B2_WEB_PROVE_LOG"], `${JSON.stringify(proving, null, 2)}\n`);
  await run.browser?.close();
  await run.server?.close();
  // wrangler and its workerd children, as one process group.
  if (run.relay?.pid) {
    try {
      process.kill(-run.relay.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
});

// ---- the tests ----------------------------------------------------------------------------

describe("B2 web wallet (localnet build)", () => {
  it("1 · create a wallet in one tap, stay signed in after a reload, and import it from the recovery phrase in a fresh profile", async () => {
    const { context, page } = await open();
    await loaded(page, "onboarding");
    // Before Create or Import: only the first screen's code, no engine file, no snapshot.
    await page.waitForLoadState("networkidle");
    const first = received.get(context)!;
    expect(first.bytes).toBeLessThan(5_000_000);
    expect(first.urls.filter((url) => url.includes("/pinned/") || url.endsWith(".wasm"))).toEqual([]);
    await shot(page, "01-onboarding");
    const phrase = await createWallet(page, true);
    expect(phrase.split(/\s+/).length).toBe(24);
    await synced(page);
    const address = (await tid(page, "private-address").textContent()) ?? "";
    expect(address.startsWith("b2:")).toBe(true);
    await page.waitForFunction(() => document.querySelector('[data-testid="public-address"]')?.textContent !== "", null, { timeout: 120_000 });
    const publicAddress = (await tid(page, "public-address").textContent()) ?? "";
    expect(await page.locator('input[type="password"]:visible').count()).toBe(0);
    await page.reload();
    await loaded(page, "home");
    await shot(page, "03-signed-in");
    expect(await tid(page, "private-address").textContent()).toBe(address);
    await synced(page);
    run.a = { context, page, phrase, address, publicAddress };

    const fresh = await open();
    await loaded(fresh.page, "onboarding");
    await tid(fresh.page, "onboarding-restore").click();
    await loaded(fresh.page, "import");
    await shot(fresh.page, "04-import");
    await tid(fresh.page, "import-secret").fill(phrase);
    await fresh.page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="import-submit"]')!.disabled, null, { timeout: 60_000 });
    await tid(fresh.page, "import-submit").click();
    await loaded(fresh.page, "home");
    expect(await tid(fresh.page, "private-address").textContent()).toBe(address);
    await fresh.context.close();
  });

  it("2 and 3 · shield, send, receive and unshield with every proof in the page; requests only to the page, the RPC and the relay; relay bodies only the signed transaction", async () => {
    const a = run.a.page;
    await synced(a);
    await airdrop(run.conn, run.a.publicAddress as never, 2n * LAMPORTS);
    await go(a, "home");
    await page_shot_home(a);
    const b = await open();
    await createWallet(b.page);
    await synced(b.page);
    await b.page.waitForFunction(() => document.querySelector('[data-testid="public-address"]')?.textContent !== "", null, { timeout: 120_000 });
    run.b = { ...b, address: (await tid(b.page, "private-address").textContent()) ?? "", publicAddress: (await tid(b.page, "public-address").textContent()) ?? "" };
    run.requests.length = 0;

    // T6: the Shield review's total (amount, pool fee and network fee, read from the chain) is what the public account loses.
    const publicBefore = await run.conn.client.getBalance(run.a.publicAddress as never);
    let shieldReview: Record<string, bigint | string> = {};
    await operation(a, "shield", async () => {
      await tid(a, "shield-asset").selectOption("SOL");
      await tid(a, "shield-amount").fill("0.5");
      await tid(a, "shield-amount").dispatchEvent("input");
      shieldReview = await review(a, "shield");
      expect(shieldReview["amount"]).toBe(500_000_000n);
      expect(shieldReview["network"]).toBeGreaterThan(0n);
      expect(shieldReview["total"]).toBe((shieldReview["amount"] as bigint) + (shieldReview["pool"] as bigint) + (shieldReview["network"] as bigint));
    }, ["06-shield-form", "07-shield-done"]);
    expect(publicBefore - (await run.conn.client.getBalance(run.a.publicAddress as never))).toBe(shieldReview["total"]);

    // T5 in the page: the relay busy twice (503 relay_unavailable): the busy message after one automatic retry; balance, pending and history unchanged.
    await go(a, "home");
    const [balancesBefore, historyBefore] = [await bridge<unknown>(a, "balances"), await bridge<unknown[]>(a, "history")];
    const busyFrom = run.requests.length;
    relayRefusal.refused = 0;
    relayRefusal.on = true;
    await go(a, "send");
    await tid(a, "send-to").fill(run.b.address);
    await tid(a, "send-asset").selectOption("SOL");
    await tid(a, "send-amount").fill("0.2");
    await tid(a, "send-amount").dispatchEvent("input");
    await tid(a, "send-submit").click();
    await tid(a, "error").waitFor({ state: "visible", timeout: 600_000 });
    expect(await tid(a, "error").textContent()).toBe("The relay is busy right now. Please try again in a few minutes.");
    relayRefusal.on = false;
    expect(relayRefusal.refused, "one submission and one automatic retry").toBe(2);
    expect(await bridge<unknown>(a, "balances")).toEqual(balancesBefore);
    expect(await bridge<unknown[]>(a, "history")).toEqual(historyBefore);
    expect((await bridge<{ pending: string[] }>(a, "syncStatus")).pending).toEqual([]);
    run.requests.splice(busyFrom);

    // T7: the Send review says who pays the network fee.
    await operation(a, "send", async () => {
      await tid(a, "send-to").fill(run.b.address);
      await tid(a, "send-asset").selectOption("SOL");
      await tid(a, "send-amount").fill("0.2");
      await tid(a, "send-amount").dispatchEvent("input");
      const sendReview = await review(a, "send");
      expect(sendReview["text:network"]).toBe("Paid by the relay");
      expect(sendReview["text:pool"]).toBe("Paid by the relay");
      expect(sendReview["total"]).toBe(200_000_000n);
    }, ["08-send-form", "09-send-done"]);

    await go(b.page, "receive");
    await shot(b.page, "10-receive");
    await go(b.page, "home");
    await tid(b.page, "home-sync").click();
    await b.page.waitForFunction(() => document.querySelector('[data-testid="private-balance-SOL"]')?.textContent === "200000000", null, { timeout: 180_000 });
    await shot(b.page, "11-home-received");
    await operation(b.page, "unshield", async () => {
      await tid(b.page, "unshield-own").click();
      await tid(b.page, "unshield-asset").selectOption("SOL");
      await tid(b.page, "unshield-amount").fill("0.1");
      await tid(b.page, "unshield-amount").dispatchEvent("input");
      // T7: the Unshield review says who pays the network fee.
      const unshieldReview = await review(b.page, "unshield");
      expect(unshieldReview["text:network"]).toBe("Paid by the relay");
      expect(unshieldReview["total"]).toBe(100_000_000n);
    }, ["12-unshield-form", "13-unshield-done"]);
    await go(b.page, "activity");
    await tid(b.page, "activity-refresh").click();
    await b.page.waitForTimeout(1500);
    await shot(b.page, "14-activity");
    await go(b.page, "settings");
    await shot(b.page, "15-settings");

    // Requests: the page origin, the RPC and the relay only; nothing to the local prover or the indexer.
    const endpoints = endpointsFromEnv();
    const allowed = new Set([ORIGIN, new URL(endpoints.solanaRpcUrl).origin, RELAY]);
    const origins = new Set(run.requests.map((request) => new URL(request.url).origin));
    expect([...origins].filter((origin) => !allowed.has(origin))).toEqual([]);
    expect(run.requests.filter((request) => request.url.startsWith(endpoints.proverUrl))).toEqual([]);
    expect(run.requests.some((request) => request.url.startsWith(endpoints.solanaRpcUrl) && request.body.includes("sendTransaction"))).toBe(true);
    // Relay: the send and the unshield went through it, each body only { transaction } (base64 of a transaction).
    const submits = run.requests.filter((request) => request.url === `${RELAY}/v1/submit` && request.method === "POST");
    expect(submits.length).toBe(2);
    for (const submit of submits) {
      const body = JSON.parse(submit.body) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["transaction"]);
      expect(typeof body["transaction"]).toBe("string");
      expect(Buffer.from(body["transaction"] as string, "base64").toString("base64")).toBe(body["transaction"]);
    }
    expect(run.requests.filter((request) => request.url.startsWith(RELAY) && !["/v1/info", "/v1/submit"].includes(new URL(request.url).pathname))).toEqual([]);
  });

  it("4 · at rest: no plaintext recovery phrase, private key or note data in IndexedDB or localStorage", async () => {
    const a = run.a.page;
    await synced(a);
    const secret = publicSecret(run.a.phrase);
    const words = run.a.phrase.split(" ");
    // Note data: the wallet's plaintext state as b2-core writes it, from the same phrase in Node.
    const store = new MemoryStateStore();
    const wallet = await B2Wallet.open({ mnemonic: run.a.phrase, connection: run.conn, store });
    await wallet.syncAll();
    await wallet.flush();
    const sync = await store.loadSync();
    wallet.destroy();
    expect(sync, "the wallet's synced notes").toBeDefined();
    // The notes' secrets: each found UTXO's claim, and the nullifier of each unspent one (public only once spent).
    const state = cborDecode(Buffer.from(sync!, "base64")) as { utxos: { claim: Uint8Array; nullifier: Uint8Array; spent: boolean }[] };
    const secrets = state.utxos.flatMap((utxo) => [utxo.claim, ...(utxo.spent ? [] : [utxo.nullifier])]);
    expect(secrets.length).toBeGreaterThan(1);
    const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
    const fields = secrets.flatMap((bytes) => [latin1(bytes), Buffer.from(bytes).toString("hex"), Buffer.from(bytes).toString("base64")]);
    const markers = [run.a.phrase, words.slice(0, 4).join(" "), words.slice(-4).join(" "), Buffer.from(secret).toString("hex"), Buffer.from(secret).toString("base64"), JSON.stringify([...secret]).slice(1, 40), '"mnemonic"', ...fields];
    const scan = await a.evaluate(async (needles) => {
      const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
      const text = (value: unknown): string => {
        // A base64 string is searched decoded too: a plaintext state in b2-core's format is base64 of CBOR.
        if (typeof value === "string") return /^[A-Za-z0-9+/]{40,}={0,2}$/.test(value) ? `${value}\n${atob(value)}` : value;
        if (value instanceof Uint8Array) return latin1(value);
        if (value instanceof ArrayBuffer) return latin1(new Uint8Array(value));
        return JSON.stringify(value, (_, inner) => (inner instanceof Uint8Array ? latin1(inner) : inner));
      };
      const found: string[] = [];
      const stores: Record<string, number> = {};
      let stateRecords: { binary: boolean; json: boolean }[] = [];
      for (const { name } of await indexedDB.databases()) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        for (const store of Array.from(db.objectStoreNames)) {
          const values = await new Promise<unknown[]>((resolve) => {
            const request = db.transaction(store).objectStore(store).getAll();
            request.onsuccess = () => resolve(request.result);
          });
          stores[`${name}/${store}`] = values.length;
          if (store === "state") stateRecords = values.map((value) => ({ binary: value instanceof Uint8Array, json: (() => { try { JSON.parse(text(value)); return true; } catch { return false; } })() }));
          for (const value of values) for (const needle of needles) if (text(value).includes(needle)) found.push(`${name}/${store}: marker ${needles.indexOf(needle)}`);
        }
        db.close();
      }
      for (let index = 0; index < localStorage.length; index++) {
        const value = localStorage.getItem(localStorage.key(index)!) ?? "";
        for (const needle of needles) if (value.includes(needle)) found.push(`localStorage: marker ${needles.indexOf(needle)}`);
      }
      return { found, stores, stateRecords, localStorage: localStorage.length };
    }, markers);
    expect(scan.found).toEqual([]);
    expect(scan.stores["b2-wallet/meta"]).toBeGreaterThan(0);
    expect(scan.stateRecords.length).toBeGreaterThan(0);
    expect(scan.stateRecords.every((record) => record.binary && !record.json)).toBe(true);
    expect(scan.stores["b2-wallet/transactions"]).toBeGreaterThan(0);
  });

  it("6 · cross-origin isolated with the threaded prover; without isolation the single-threaded prover completes a transfer", async () => {
    const status = await bridge<{ poolProver: { threads: number; crossOriginIsolated: boolean } }>(run.a.page, "syncStatus");
    expect(status.poolProver.crossOriginIsolated).toBe(true);
    expect(status.poolProver.threads).toBeGreaterThan(0);

    await serve(run.dist, false);
    const page = await run.a.context.newPage();
    await run.a.page.close();
    await page.goto(ORIGIN);
    expect(await page.evaluate(() => globalThis.crossOriginIsolated)).toBe(false);
    // Signed in on this device: Home without a prompt.
    await loaded(page, "home");
    await synced(page);
    const single = await bridge<{ poolProver: { threads: number; crossOriginIsolated: boolean } }>(page, "syncStatus");
    expect(single.poolProver).toEqual({ threads: 0, crossOriginIsolated: false });
    await operation(page, "send", async () => {
      await tid(page, "send-to").fill(run.b.address);
      await tid(page, "send-asset").selectOption("SOL");
      await tid(page, "send-amount").fill("0.05");
      await tid(page, "send-amount").dispatchEvent("input");
    });
    run.a.page = page;
    await serve(run.dist, true);
  });

  it("13 · T3-T6 delta feed: base + chunks + RPC remainder equals RPC alone; tampered or forged chunks fall back; feed requests the same for every wallet; a second restore downloads only new chunks", async () => {
    const feedDir = join(run.dist, "feed");
    await rm(feedDir, { recursive: true, force: true });
    await mkdir(feedDir, { recursive: true });
    await writeFile(join(feedDir, "base.json"), JSON.stringify(run.base));
    const bucket = folderBucket(run.dist);
    // T3: chunks covering every pool transaction since the snapshot, then one more the feed does not hold.
    await feedUpToTip(bucket);
    const covered = (await readManifest()).chunks.length;
    expect(covered).toBeGreaterThan(0);
    await poolTransaction();

    const fed = await restoreA();
    const withFeed = await restoreState(fed.page);
    expect(withFeed.restore.fromFeed, "transactions from the feed").toBeGreaterThan(0);
    expect(withFeed.restore.fromRpc, "transactions from the RPC").toBeGreaterThan(0);
    expect(withFeed.restore.feed).toMatchObject({ chunks: covered, downloaded: covered });
    await rm(join(run.dist, "feed-off"), { recursive: true, force: true });
    await cp(feedDir, join(run.dist, "feed-off"), { recursive: true });
    await rm(feedDir, { recursive: true });
    const plain = await restoreA();
    const rpcOnly = await restoreState(plain.page);
    await cp(join(run.dist, "feed-off"), feedDir, { recursive: true });
    expect(rpcOnly.restore.fromFeed).toBe(0);
    expect(rpcOnly.restore.feed).toBeNull();
    expect(withFeed.roots).toEqual(rpcOnly.roots);
    expect(withFeed.balances).toEqual(rpcOnly.balances);
    expect(withFeed.history).toEqual(rpcOnly.history);
    await plain.context.close();

    // T5: a second wallet, created in another profile: the same feed requests, URL for URL and header for header.
    const other = await open();
    const otherRequests = feedRequests(other.context);
    await createWallet(other.page);
    await synced(other.page);
    expect((await restoreState(other.page)).restore.fromFeed).toBeGreaterThan(0);
    expect(otherRequests.length).toBeGreaterThan(0);
    expect(otherRequests.every((request) => !request.url.includes("?"))).toBe(true);
    expect(sorted(otherRequests)).toEqual(sorted(fed.requests));
    await other.context.close();

    // T6: the same profile, the wallet removed and restored again after one more chunk: only that chunk is downloaded.
    await poolTransaction();
    await feedUpToTip(bucket);
    const chunks = (await readManifest()).chunks;
    expect(chunks.length).toBeGreaterThan(covered);
    expect(await bridge<null>(fed.page, "removeWallet")).toBeNull();
    fed.requests.length = 0;
    await fed.page.reload();
    await restoreInto(fed.page);
    const again = await restoreState(fed.page);
    const fetched = fed.requests.filter((request) => request.url.includes("/feed/chunks/")).map((request) => request.url.split("/").pop());
    expect(fetched.sort()).toEqual(chunks.slice(covered).map((chunk) => chunk.name).sort());
    expect(again.restore.feed).toMatchObject({ chunks: chunks.length, downloaded: chunks.length - covered });
    await fed.context.close();

    // T4: a chunk whose bytes are not the manifest's sha256: rejected; the RPC catches up alone, to the same state.
    const manifest = await readManifest();
    const truth = await restoreState((await restoreA()).page);
    const wrongSha = { ...manifest, chunks: manifest.chunks.map((chunk, index) => (index === 0 ? { ...chunk, sha256: "00".repeat(32) } : chunk)) };
    await writeFile(join(feedDir, "manifest.json"), JSON.stringify(wrongSha));
    const tampered = await restoreA();
    const afterTamper = await restoreState(tampered.page);
    expect(afterTamper.restore.fromFeed).toBe(0);
    expect(String((afterTamper.restore.feed as { rejected?: string }).rejected)).toMatch(/sha256/);
    expect(afterTamper.roots).toEqual(truth.roots);
    expect(afterTamper.balances).toEqual(truth.balances);
    await tampered.context.close();
    // A chunk that matches its sha256 but holds a changed output commitment: its root is not on chain; rejected, same fallback.
    const forged = await forgedChunk(manifest.chunks[0]!.name);
    const forgedManifest = { ...manifest, chunks: manifest.chunks.map((chunk, index) => (index === 0 ? { ...chunk, name: forged.name, sha256: forged.sha256, bytes: forged.bytes } : chunk)) };
    await writeFile(join(feedDir, "manifest.json"), JSON.stringify(forgedManifest));
    const fooled = await restoreA();
    const afterForgery = await restoreState(fooled.page);
    expect(afterForgery.restore.fromFeed).toBe(0);
    const forgeryReason = String((afterForgery.restore.feed as { rejected?: string }).rejected);
    expect(["root", "replay"].some((word) => forgeryReason.includes(word)), forgeryReason).toBe(true);
    expect(afterForgery.roots).toEqual(truth.roots);
    expect(afterForgery.balances).toEqual(truth.balances);
    await fooled.context.close();
    await forged.restore();
    await writeFile(join(feedDir, "manifest.json"), JSON.stringify(manifest));
  });

  it("5 · a tampered pinned file is refused where it is first used, with a clear error and Retry: the vault helper or hasher when Create opens, the snapshot in the first sync, a prover runtime or key before a proof", async () => {
    const config = { snapshot: await readFile(run.snapshot), deposit: await readFile(join(ROOT, "programs", "vault", "target", "zk", "vault-program", "deposit", "pk.bin")) };
    const assets = await readdir(join(run.dist, "assets"));
    const manifest = JSON.parse(await readFile(join(APP, "node_modules", "@heliuslabs", "spr-web-prover", "dist", "runtime", "manifest.json"), "utf8")) as { files: { path: string; sha256: string }[] };
    const threads = manifest.files.find((file) => file.path === "threads/zopro_spr_bg.wasm")!.sha256;
    const vaultWasm = sha256(await readFile(join(ROOT, ".cache", "web-build", "wasm-localnet", "vault_prover_wasm_bg.wasm")));
    let runtime = "";
    let vault = "";
    for (const name of assets.filter((entry) => entry.endsWith(".wasm"))) {
      const digest = sha256(await readFile(join(run.dist, "assets", name)));
      if (digest === threads) runtime = `assets/${name}`;
      if (digest === vaultWasm) vault = `assets/${name}`;
    }
    const poolDir = (await readdir(join(run.dist, "pinned"))).find((entry) => entry.startsWith("pool-"))!;
    const hasher = `assets/light_wasm_hasher_bg.wasm`;
    // A build with the version 2 snapshot (unless B2_FAST_SYNC=0) reads its tree state first: tampered too, so the first sync falls back to version 1.
    const v2Manifest = join(ROOT, ".cache", "web-build", "snapshot-v2-localnet", "manifest.json");
    const v2Core = process.env["B2_FAST_SYNC"] !== "0" ? `pinned/${(JSON.parse(await readFile(v2Manifest, "utf8")) as { core: { sha256: string } }).core.sha256}` : undefined;
    const targets: [string, string, "start" | "sync" | "keys", (string | undefined)?][] = [
      ["vault prover (WebAssembly)", vault, "start"],
      ["Poseidon hasher light_wasm_hasher_bg.wasm", hasher, "start"],
      ["tree snapshot part 1", `pinned/${sha256(config.snapshot.subarray(0, 20 * 1024 * 1024))}`, "sync", v2Core],
      ["pool prover runtime (threads)", runtime, "keys"],
      ["pool key transfer_confidential_1_2.zopro", `pinned/${poolDir}/transfer_confidential_1_2.zopro`, "keys"],
      ["vault key deposit/pk.bin", `pinned/${sha256(config.deposit)}`, "keys"],
    ];
    for (const [label, file, where, also] of targets) {
      expect(file, label).not.toBe("");
      const copy = join(WORK, `tampered-${targets.findIndex(([name]) => name === label)}`);
      await rm(copy, { recursive: true, force: true });
      await cp(run.dist, copy, { recursive: true });
      for (const tampered of [file, ...(also ? [also] : [])]) {
        const bytes = await readFile(join(copy, tampered));
        const middle = Math.floor(bytes.length / 2);
        bytes[middle] = bytes[middle]! ^ 0x01;
        await writeFile(join(copy, tampered), bytes);
      }
      await serve(copy);
      const { context, page } = await open();
      if (where === "start") {
        await loaded(page, "onboarding");
        await tid(page, "onboarding-create").click();
        await tid(page, "fatal").waitFor({ state: "visible", timeout: 120_000 });
        const text = (await tid(page, "fatal").textContent()) ?? "";
        expect(text).toContain("B2 cannot start");
        expect(text).toContain(label);
        expect(await tid(page, "boot-retry").isVisible()).toBe(true);
        if (label.startsWith("vault")) await shot(page, "16-refused-to-start");
      } else {
        await createWallet(page);
        if (where === "sync") {
          await tid(page, "sync-failed").waitFor({ state: "visible", timeout: 180_000 });
          expect((await tid(page, "sync-failed").textContent()) ?? "").toContain(label);
          expect(await tid(page, "sync-replay").isVisible()).toBe(true);
          expect(await page.locator('[data-testid="sync-status"]').getAttribute("data-phase")).not.toBe("synced");
        } else {
          await go(page, "shield");
          const note = page.locator('[data-keys="shield"]');
          await note.waitFor({ state: "visible", timeout: 180_000 });
          expect((await note.textContent()) ?? "").toContain(label);
          expect(await tid(page, "shield-submit").isDisabled()).toBe(true);
          expect(await tid(page, "shield-keys-retry").isVisible()).toBe(true);
        }
      }
      await context.close();
      await rm(copy, { recursive: true, force: true });
    }
    await serve(run.dist);
  });

  it("7 and 8 · the mainnet build: exactly the mainnet program, state account, keys and relay; the default RPC in the output and not in git; _headers and _redirects", async () => {
    const out = join(WORK, "mainnet");
    build(out, ["--mainnet"]);
    const pinned = JSON.parse(await readFile(join(APP, "mainnet-beta.json"), "utf8")) as Record<string, string>;
    const js: string[] = [];
    for (const name of (await readdir(join(out, "assets"))).filter((entry) => entry.endsWith(".js"))) js.push(await readFile(join(out, "assets", name), "utf8"));
    const bundle = js.join("\n");
    const values = (key: string) => [...bundle.matchAll(new RegExp(`["'\`]?${key}["'\`]?:["\`]([^"\`]*)["\`]`, "g"))].map((match) => match[1]);
    expect(values("network")).toContain("mainnet-beta");
    expect(new Set(values("vaultProgramId"))).toEqual(new Set(["E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6"]));
    expect(new Set(values("vaultState"))).toEqual(new Set(["B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h"]));
    expect(new Set(values("relayUrl")).size).toBe(1);
    expect(values("relayUrl")[0]).toMatch(/^https:\/\/[^\s/]+/);
    expect(new Set(values("genesisHash"))).toEqual(new Set([pinned["genesisHash"]]));
    expect(bundle).toContain(pinned["snapshotSha256"]!);
    // Every vault key of the mainnet program (vault_universal since S5c) is one the docs record, and it is in the output under its sha256.
    const docs = (await readFile(join(ROOT, "docs", "SETUP.md"), "utf8")) + (await readFile(join(ROOT, "docs", "mainnet-rollout.md"), "utf8"));
    const shipped = new Set(await readdir(join(out, "pinned")));
    let keys = 0;
    for (const name of ["deposit", "release", "shield", "vault_universal", "unshield"]) {
      for (const file of ["pk.bin", "vk.bin"]) {
        const digest = sha256(await readFile(join(ROOT, pinned["vaultKeys"]!, name, file)));
        expect(docs, `${name}/${file} is recorded`).toContain(`| ${name} | \`${file}\` | \`${digest}\` |`);
        expect(bundle).toContain(digest);
        expect(shipped.has(digest)).toBe(true);
        expect(sha256(await readFile(join(out, "pinned", digest)))).toBe(digest);
        keys++;
      }
    }
    expect(keys).toBe(10);
    const { KEY_DIGESTS } = (await import(join(APP, "node_modules", "@heliuslabs", "spr-web-prover", "dist", "key-digests.js"))) as { KEY_DIGESTS: Record<string, { sha256: string }> };
    for (const name of ["transfer_confidential_1_2.key", "transfer_confidential_2_2.key"]) expect(bundle).toContain(KEY_DIGESTS[name]!.sha256);
    // The snapshot's parts add up to the pinned file.
    const snapshot = await readFile(join(ROOT, pinned["snapshotFile"]!));
    expect(sha256(snapshot)).toBe(pinned["snapshotSha256"]);
    // The default RPC: in the built output, not in git (tracked files or history).
    const rpc = (await readFile(join(ROOT, ".env"), "utf8")).split("\n").find((line) => line.startsWith("B2_WEB_RPC_URL="))?.slice("B2_WEB_RPC_URL=".length).replace(/^(["'])(.*)\1$/, "$2") ?? "";
    expect(rpc.startsWith("https://"), "B2_WEB_RPC_URL in .env").toBe(true);
    expect(bundle.includes(rpc)).toBe(true);
    expect(spawnSync("git", ["grep", "-q", "-F", rpc], { cwd: ROOT }).status).toBe(1);
    expect(spawnSync("git", ["log", "--all", "--oneline", "-S", rpc], { cwd: ROOT, encoding: "utf8" }).stdout).toBe("");
    // Hosting files.
    const headers = await readFile(join(out, "_headers"), "utf8");
    for (const line of [
      "/*",
      "  Cross-Origin-Opener-Policy: same-origin",
      "  Cross-Origin-Embedder-Policy: require-corp",
      `  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ${new URL(rpc).origin} ${new URL(pinned["relayUrl"]!).origin}; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`,
      "  Referrer-Policy: no-referrer",
    ])
      expect(headers.split("\n")).toContain(line);
    expect((await readFile(join(out, "_redirects"), "utf8")).trim().split(/\s+/)).toEqual(["/*", "/index.html", "200"]);
    // No third-party script, style, font or image: every reference in the page is to its own files.
    const html = await readFile(join(out, "index.html"), "utf8");
    // The canonical address and og:url name the site; they are not resources the page loads.
    expect(html).toContain('<link rel="canonical" href="https://app.b2privacy.org/" />');
    expect(html).toContain('<meta property="og:url" content="https://app.b2privacy.org/" />');
    expect(html.replace('<link rel="canonical" href="https://app.b2privacy.org/" />', "")).not.toMatch(/\b(src|href)="https?:\/\//);
    expect([...html.matchAll(/\b(?:src|href)="(\/assets\/[^"]+)"/g)].every((match) => /-[A-Za-z0-9_-]{8}\.(js|css)$/.test(match[1]!))).toBe(true);
    for (const css of (await readdir(join(out, "assets"))).filter((entry) => entry.endsWith(".css"))) expect(await readFile(join(out, "assets", css), "utf8")).not.toMatch(/url\(\s*["']?https?:/);
    await rm(out, { recursive: true, force: true });
  });

  it("11 · screenshots of every screen", () => {
    expect(run.shots.length).toBeGreaterThanOrEqual(15);
  });
});

async function page_shot_home(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector('[data-testid^="public-balance-"]') !== null, null, { timeout: 120_000 });
  await shot(page, "05-home");
}
