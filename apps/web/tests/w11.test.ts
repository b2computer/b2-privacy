// Milestone W11 (fast sync) in the web app, headless Chromium, localnet:
//
//   T3 a second visit applies only the feed's new chunks onto the stored tree
//      state; a corrupted stored state is discarded and the app recovers from
//      the snapshot;
//   T4 a version 2 snapshot with one altered byte is refused by its pin, one
//      with a wrong root by the root check; the app falls back to version 1.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type BrowserContext, type Page } from "playwright";
import { generateKeyPairSigner } from "@solana/kit";
import { B2Wallet, DEFAULT_VAULT_ARTIFACTS, MemoryStateStore, SOL, callVaultHelper, connect, decodeWebSnapshotCore, encodeWebSnapshotCore, endpointsFromEnv, generateMnemonic, type B2Connection } from "b2-core";
import { rpcOver, runFeed, type FeedBucket, type Manifest } from "../../feed/src/feed.ts";
import { airdrop } from "../../../tests/helpers/chain.js";
import { writeWebSnapshotV2 } from "../../../scripts/websnapshot-v2.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "w11-web");
const PORT = 5185;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const LAMPORTS = 1_000_000_000n;

const run = {
  conn: undefined as unknown as B2Connection,
  server: undefined as Served | undefined,
  dist: join(WORK, "dist"),
  snapshot: join(WORK, "snapshot.bin.gz"),
  mnemonic: generateMnemonic(),
  owner: undefined as unknown as B2Wallet,
  sponsor: undefined as unknown as Awaited<ReturnType<typeof generateKeyPairSigner>>,
};

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function build(out: string, extra: string[]): void {
  const result = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", out, "--relay", "http://127.0.0.1:8799", "--snapshot", run.snapshot, ...extra], { cwd: ROOT, env: { ...process.env, B2_SEND_PRIVATELY: "0", B2_FAST_SYNC: "1" }, stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0) throw new Error("build:web failed");
}

async function serve(dir: string): Promise<void> {
  await run.server?.close();
  run.server = await serveApp(dir, { port: PORT });
}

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

/** Runs the feed until it holds the tree's newest transaction (it reads at finalized). */
async function feedUpToTip(dist: string): Promise<Manifest> {
  const url = endpointsFromEnv().solanaRpcUrl;
  const [newest] = await run.conn.client.solanaRpc.getSignaturesForAddress(run.conn.client.tree, { limit: 1, commitment: "confirmed" }).send();
  for (let attempt = 0; attempt < 120; attempt++) {
    const manifest = await runFeed({ FEED: folderBucket(dist), FEED_RPC_URL: url, FEED_TREE: run.conn.client.tree }, Date.now(), rpcOver(url));
    if (manifest?.cursor.signature === newest!.signature) return manifest;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("the feed did not reach the tree's newest transaction");
}

/** One more pool transaction that pays the wallet under test. */
async function payOwner(amount: bigint): Promise<void> {
  const funder = await generateKeyPairSigner();
  await airdrop(run.conn, funder.address, amount + LAMPORTS / 10n);
  await run.owner.shield({ from: funder, asset: SOL, amount });
}

async function open(profile: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await chromium.launchPersistentContext(profile, { headless: true });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
  return { context, page };
}

/** Home, after this visit's first sync: the balance shown and how the tree state came in. */
async function synced(page: Page): Promise<{ sol: bigint; restore: Record<string, unknown> }> {
  await tid(page, "screen-home").waitFor({ state: "visible", timeout: 180_000 });
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced" && document.querySelector<HTMLElement>('[data-testid="home-updating"]')?.hidden === true, null, { timeout: 300_000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="private-balance-SOL"]') !== null, null, { timeout: 60_000 });
  const sol = BigInt((await tid(page, "private-balance-SOL").textContent()) ?? "0");
  const status = await page.evaluate(async () => (await (window as unknown as { b2: { syncStatus(): Promise<{ value: { restore: Record<string, unknown> } }> } }).b2.syncStatus()).value);
  return { sol, restore: status.restore ?? {} };
}

async function importOwner(page: Page): Promise<void> {
  await tid(page, "screen-onboarding").waitFor({ state: "visible", timeout: 180_000 });
  await tid(page, "onboarding-restore").click();
  await tid(page, "import-secret").fill(run.mnemonic);
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="import-submit"]')!.disabled, null, { timeout: 60_000 });
  await tid(page, "import-submit").click();
}

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  run.conn = await connect({ endpoints: endpointsFromEnv() });
  run.sponsor = await generateKeyPairSigner();
  await airdrop(run.conn, run.sponsor.address, 10n * LAMPORTS);
  run.owner = await B2Wallet.open({ mnemonic: run.mnemonic, connection: run.conn, sponsor: run.sponsor, store: new MemoryStateStore() });
  await payOwner(100_000_000n);
  await payOwner(200_000_000n);
  const exporter = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
  const web = await exporter.exportWebSnapshot();
  exporter.destroy();
  const packed = gzipSync(web.bytes);
  await writeFile(run.snapshot, packed);
  build(run.dist, []);
  await mkdir(join(run.dist, "feed"), { recursive: true });
  await writeFile(join(run.dist, "feed", "base.json"), JSON.stringify({ sha256: sha256(packed), slot: Number(web.finalizedSlot), signature: web.lastSignature }));
  await serve(run.dist);
}, 900_000);

afterAll(async () => {
  run.owner?.destroy();
  await run.server?.close();
});

describe("W11: fast sync in the web app", () => {
  it("T3 a second visit applies only the new chunks; a corrupted stored state is discarded and recovered from the snapshot", async () => {
    const profile = await mkdtemp(join(WORK, "t3-"));
    let visit = await open(profile);
    await importOwner(visit.page);
    let seen = await synced(visit.page);
    expect(seen.restore["version"], "the first visit loads the version 2 tree state").toBe(2);
    expect(seen.sol).toBe(300_000_000n);
    await visit.context.close();

    // Two more payments, in the feed's chunks.
    await payOwner(10_000_000n);
    await payOwner(20_000_000n);
    const second = await feedUpToTip(run.dist);
    visit = await open(profile);
    seen = await synced(visit.page);
    expect(seen.restore["version"], "no snapshot import: the stored state carries on").toBe("stored");
    const newEntries = second.chunks.length;
    expect(seen.restore["fromFeed"], "the new transactions came from the feed").toBeGreaterThanOrEqual(2);
    expect((seen.restore["feed"] as { downloaded: number }).downloaded).toBe(newEntries);
    expect(seen.sol).toBe(330_000_000n);
    await visit.context.close();

    // One more: only its chunk is new.
    await payOwner(5_000_000n);
    const third = await feedUpToTip(run.dist);
    visit = await open(profile);
    seen = await synced(visit.page);
    expect((seen.restore["feed"] as { downloaded: number }).downloaded, "only the new chunk is downloaded").toBe(third.chunks.length - second.chunks.length);
    expect(seen.restore["fromFeed"], "only its transactions are applied").toBeGreaterThanOrEqual(1);
    expect(seen.restore["fromFeed"]).toBeLessThan(second.chunks.length + 3);
    expect(seen.sol).toBe(335_000_000n);

    // Corrupt the stored tree state: its listing loses its last entry, the checkpoint stays.
    await visit.page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("b2-wallet");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const state = await new Promise<{ listing: unknown[] }>((resolve) => {
        const request = db.transaction("mirror").objectStore("mirror").get("state");
        request.onsuccess = () => resolve(request.result as { listing: unknown[] });
      });
      state.listing.pop();
      await new Promise<void>((resolve) => {
        const tx = db.transaction("mirror", "readwrite");
        tx.objectStore("mirror").put(state, "state");
        tx.oncomplete = () => resolve();
      });
      db.close();
    });
    await visit.context.close();
    visit = await open(profile);
    seen = await synced(visit.page);
    expect(seen.restore["recovered"], "the stored state was discarded and the snapshot loaded again").toBe(true);
    expect(seen.sol).toBe(335_000_000n);
    await visit.context.close();
  }, 1_800_000);

  it("T4 a version 2 snapshot with one altered byte is refused by its pin, one with a wrong root by the root check; the app falls back to version 1", async () => {
    // One altered byte in the tree state file.
    const tampered = join(WORK, "tampered");
    await rm(tampered, { recursive: true, force: true });
    await cp(run.dist, tampered, { recursive: true });
    const manifest = JSON.parse(await readFile(join(ROOT, ".cache", "web-build", "snapshot-v2-localnet", "manifest.json"), "utf8")) as { core: { sha256: string } };
    const corePath = join(tampered, "pinned", manifest.core.sha256);
    const bytes = await readFile(corePath);
    bytes[Math.floor(bytes.length / 2)]! ^= 0x01;
    await writeFile(corePath, bytes);
    await serve(tampered);
    let visit = await open(await mkdtemp(join(WORK, "t4a-")));
    await importOwner(visit.page);
    let seen = await synced(visit.page);
    expect(seen.restore["version"], "version 1 after the pin refused version 2").toBe(1);
    expect(String(seen.restore["v2Refused"])).toMatch(/sha256/);
    expect(seen.sol).toBeGreaterThanOrEqual(300_000_000n);
    await visit.context.close();

    // A wrong root: the tree state's UTXO root changed, the files pinned as they are.
    const wrong = join(WORK, "wrong-root");
    await writeWebSnapshotV2(new Uint8Array(await readFile(run.snapshot)), wrong);
    const v2 = JSON.parse(await readFile(join(wrong, "manifest.json"), "utf8")) as { core: { name: string; sha256: string; bytes: number } };
    const core = decodeWebSnapshotCore(new Uint8Array(gunzipSync(await readFile(join(wrong, v2.core.name)))));
    const account = (await run.conn.client.solanaRpc.getAccountInfo(run.conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send()).value!;
    const state = (await callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "mirror", { treeAccount: new Uint8Array(Buffer.from(account.data[0], "base64")), tree: core.tree, poolProgram: core.poolProgram, transactions: [], leaves: [], values: [], trees: false, checkpoint: core.checkpoint, wantCheckpoint: false })) as { utxo: { mirrorRoot: Uint8Array } };
    const root = Buffer.from(state.utxo.mirrorRoot);
    const checkpoint = Buffer.from(core.checkpoint);
    // The account replica's current root (its first occurrence): the root the checkpoint claims the chain has.
    const at = checkpoint.indexOf(root);
    expect(at, "the root is in the checkpoint").toBeGreaterThan(0);
    checkpoint[at + 31]! ^= 0x01;
    const changed = gzipSync(encodeWebSnapshotCore({ ...core, checkpoint: new Uint8Array(checkpoint) }), { level: 9 });
    await writeFile(join(wrong, v2.core.name), changed);
    const rewritten = JSON.parse(await readFile(join(wrong, "manifest.json"), "utf8")) as Record<string, unknown> & { core: Record<string, unknown> };
    rewritten.core = { ...rewritten.core, sha256: sha256(changed), bytes: changed.length };
    await writeFile(join(wrong, "manifest.json"), JSON.stringify(rewritten));
    const wrongDist = join(WORK, "dist-wrong-root");
    build(wrongDist, ["--snapshot-v2", wrong]);
    await serve(wrongDist);
    visit = await open(await mkdtemp(join(WORK, "t4b-")));
    await importOwner(visit.page);
    seen = await synced(visit.page);
    expect(seen.restore["version"], "version 1 after the root check refused version 2").toBe(1);
    expect(String(seen.restore["v2Refused"])).toContain("root");
    expect(seen.sol).toBeGreaterThanOrEqual(300_000_000n);
    await visit.context.close();
    await serve(run.dist);
  }, 1_800_000);

  it("T5 idle: a synced wallet left alone for 60 s keeps no worker busy (renderer CPU), makes no requests beyond the 15 s refresh, and a route set up afterwards installs at once", async () => {
    const marker = `--b2-idle-probe=${process.pid}`;
    const browser = await chromium.launch({ args: [marker] });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const requests: string[] = [];
      context.on("request", (request) => requests.push(new URL(request.url()).pathname));
      await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
      await importOwner(page);
      await synced(page);
      await page.waitForTimeout(5_000);
      let perKind: Record<string, number> = {};
      const cpu = () => {
        const rows = spawnSync("ps", ["-A", "-o", "pid=,ppid=,time=,command="], { encoding: "utf8" }).stdout.trim().split("\n").map((line) => line.trim().split(/\s+/));
        const children = new Map<string, string[]>();
        for (const [pid, ppid] of rows) children.set(ppid!, [...(children.get(ppid!) ?? []), pid!]);
        const seconds = new Map(rows.map(([pid, , time]) => [pid!, time!.split(":").reduce((sum, part) => sum * 60 + Number(part), 0)]));
        const tree = rows.filter((row) => row.includes(marker) && !row.some((part) => part.startsWith("--type="))).map(([pid]) => pid!);
        expect(tree.length, "the browser process").toBe(1);
        for (let index = 0; index < tree.length; index++) tree.push(...(children.get(tree[index]!) ?? []));
        const kinds = new Map(rows.map((row) => [row[0]!, row.find((part) => part.startsWith("--type="))?.slice(7) ?? "browser"]));
        perKind = {};
        for (const pid of tree) perKind[kinds.get(pid)!] = (perKind[kinds.get(pid)!] ?? 0) + (seconds.get(pid) ?? 0);
        return tree.reduce((sum, pid) => sum + (seconds.get(pid) ?? 0), 0);
      };
      const [cpuBefore, requestsBefore] = [cpu(), requests.length];
      const kindsBefore = perKind;
      await page.waitForTimeout(60_000);
      const used = cpu() - cpuBefore;
      const made = requests.slice(requestsBefore);
      console.log(`idle 60 s: ${used} CPU seconds, ${made.length} requests; by process ${JSON.stringify(Object.fromEntries(Object.entries(perKind).map(([kind, seconds]) => [kind, Math.round((seconds - (kindsBefore[kind] ?? 0)) * 100) / 100])))}`);
      // The page and its workers run in the renderer; Chromium's GPU process repaints CSS animations and is not ours to count.
      const renderer = (perKind["renderer"] ?? 0) - (kindsBefore["renderer"] ?? 0);
      expect(used, "the browser's process tree was measured").toBeGreaterThan(0);
      expect(renderer, `renderer CPU seconds over 60 s idle; requests ${JSON.stringify(made.slice(0, 20))}`).toBeLessThan(6);
      // The 15 s refresh: a few RPC reads each time, nothing else.
      expect(made.filter((path) => !path.startsWith("/") || path.includes("pinned") || path.includes("feed")), "no file downloads while idle").toEqual([]);
      expect(made.length, `requests over 60 s idle: ${JSON.stringify(made)}`).toBeLessThan(60);
      const installed = await Promise.race([context.route("http://127.0.0.1:1/never", (route) => route.abort()).then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10_000))]);
      expect(installed, "a route set up on the idle page installs within 10 s").toBe(true);
    } finally {
      await browser.close();
    }
  }, 600_000);
});
