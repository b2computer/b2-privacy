import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import { generateKeyPairSigner, type Address, type Signature } from "@solana/kit";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { B2Keys, B2Wallet, MemoryStateStore, connect, endpointsFromEnv, slip10Ed25519, type B2Connection, type B2Endpoints, type FoundVaultUtxo } from "b2-core";
import { loadTokens, mintTestTokens, type TestTokens } from "../../../scripts/localnet-tokens.js";
import { coinNeedles, found, seedNeedles, type Needle } from "../../../tests/browser/needles.js";
import { airdrop } from "../../../tests/helpers/chain.js";
import { ROOT, runEvidenceDir } from "../../../tests/helpers/paths.js";
import { encodings } from "../../../tests/helpers/request-kinds.js";
import { Report, type SignatureRef } from "../../../tests/helpers/report.js";

const execFileAsync = promisify(execFile);
const APP = join(ROOT, "apps", "desktop");
const EVIDENCE_DIR = runEvidenceDir("10");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const ELECTRON = join(APP, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
const MAIN = join(APP, "dist", "main", "main.js");
const SPONSOR_FILE = join(APP, "tests", "fixtures", "m10-sponsor.json");
const PASSWORD = "localnet test password";
const LAMPORTS = 1_000_000_000n;
const HARDENED = 0x8000_0000;
const json = (value: unknown) => `${JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry), 2)}\n`;
const s = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** The bridged API as test 6 records it. */
const RECORDED_API = ["address", "balances", "create", "history", "lock", "onEvent", "publicAccount", "restore", "send", "settings", "shield", "syncStatus", "unlock", "unshield"];

interface Instance {
  readonly name: string;
  readonly profile: string;
  readonly app: ElectronApplication;
  readonly page: Page;
  readonly output: string[];
}

interface IpcEntry {
  readonly instance: string;
  readonly test: string;
  readonly channel: string;
  readonly direction: "request" | "answer" | "event";
  readonly payload: string;
  readonly at: number;
}

interface NetEntry {
  readonly instance: string;
  readonly test: string;
  readonly url: string;
  readonly method: string;
  readonly body: string;
  readonly at: number;
}

interface Evidence {
  readonly file: string;
  readonly label: string;
  readonly signature: string;
  readonly slot: string;
  readonly err: unknown;
}

const run = {
  conn: undefined as unknown as B2Connection,
  endpoints: undefined as unknown as B2Endpoints,
  tokens: undefined as unknown as TestTokens,
  report: new Report({ evidenceLink: "evidence/m10", heading: "###" }),
  instances: [] as Instance[],
  ipc: [] as IpcEntry[],
  net: [] as NetEntry[],
  rendererRequests: [] as { instance: string; url: string }[],
  evidence: [] as Evidence[],
  deviations: [] as string[],
  notMeasured: [] as string[],
  cleanups: [] as (() => Promise<void> | void)[],
  temp: "",
  /** Kept in memory only: never written to evidence. */
  phrases: { a: "", b: "" },
  profiles: { a: "", b: "", restored: "" },
  addresses: { a: "", b: "" },
  /** The test's own record of test 5. */
  record: {} as Record<string, unknown>,
  screenEntries: [] as { instance: string; screen: string; at: number }[],
  test: "0",
};

async function capture(signature: string, test: string, label: string): Promise<Evidence> {
  const rpc = run.conn.client.solanaRpc;
  const tx = await rpc.getTransaction(signature as Signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  if (!tx) throw new Error(`${signature} is not on chain`);
  const file = `${String(run.evidence.length + 1).padStart(2, "0")}-t${test}-${label}-${signature.slice(0, 8)}.json`;
  const entry: Evidence = { file, label, signature, slot: tx.slot.toString(), err: tx.meta?.err ?? null };
  run.evidence.push(entry);
  await writeFile(join(EVIDENCE_DIR, file), json({ ...entry, logs: tx.meta?.logMessages ?? [], fee: tx.meta?.fee ?? null, accountKeys: tx.transaction.message.accountKeys, computeUnits: tx.meta?.computeUnitsConsumed ?? null }));
  return entry;
}

const ref = (entry: Evidence): SignatureRef => ({ label: entry.label, signature: entry.signature, file: entry.file });

/** Starts one app instance on `profile` (its user-data folder), recording its IPC and requests. */
async function launch(name: string, profile: string, options: Readonly<{ rpcUrl?: string; executablePath?: string; args?: string[] }> = {}): Promise<Instance> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), B2_USER_DATA: profile, B2_SPONSOR_FILE: SPONSOR_FILE, B2_TEST_RECORD: "1", B2_INDEXER_URL: run.endpoints.indexerUrl };
  if (options.rpcUrl) env["B2_RPC_URL"] = options.rpcUrl;
  else env["B2_RPC_URL"] = run.endpoints.solanaRpcUrl;
  delete env["ELECTRON_RUN_AS_NODE"];
  const app = await electron.launch({ executablePath: options.executablePath ?? ELECTRON, args: options.args ?? [MAIN], env, timeout: 120_000 });
  const output: string[] = [];
  app.process().stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  app.process().stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
  const page = await app.firstWindow();
  page.on("request", (request) => run.rendererRequests.push({ instance: name, url: request.url() }));
  const instance = { name, profile, app, page, output };
  run.instances.push(instance);
  return instance;
}

/** Moves what the instance's engine recorded since the last harvest into the run's logs. */
async function harvest(instance: Instance): Promise<void> {
  const taken = await instance.app.evaluate(() => {
    const record = (globalThis as unknown as { __b2Test: { record: { net: unknown[]; ipc: unknown[] } } }).__b2Test.record;
    return { net: record.net.splice(0), ipc: record.ipc.splice(0) };
  });
  for (const entry of taken.net as Omit<NetEntry, "instance" | "test">[]) run.net.push({ ...entry, instance: instance.name, test: run.test });
  for (const entry of taken.ipc as Omit<IpcEntry, "instance" | "test">[]) run.ipc.push({ ...entry, instance: instance.name, test: run.test });
}

async function close(instance: Instance): Promise<void> {
  await harvest(instance).catch(() => undefined);
  await instance.app.close();
  run.instances = run.instances.filter((entry) => entry !== instance);
}

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function go(instance: Instance, screen: string): Promise<void> {
  if (screen === "home" || screen === "shield" || screen === "unshield") run.screenEntries.push({ instance: instance.name, screen, at: Date.now() });
  await tid(instance.page, `nav-${screen}`).click();
  await tid(instance.page, `screen-${screen}`).waitFor({ state: "visible" });
  await instance.page.waitForFunction((id) => document.querySelector<HTMLElement>(`[data-testid="screen-${id}"]`)?.dataset["loaded"] === "true", screen, { timeout: 300_000 });
}

/** Balances in a table: `prefix-<asset>` cells. */
async function table(page: Page, prefix: string): Promise<Record<string, string>> {
  return page.evaluate((start) => Object.fromEntries([...document.querySelectorAll<HTMLElement>(`[data-testid^="${start}-"]`)].map((node) => [node.dataset["testid"]!.slice(start.length + 1), node.textContent ?? ""])), prefix);
}

/** Syncs through the interface (Activity, Refresh) and returns the Activity rows. */
async function syncedActivity(instance: Instance): Promise<{ direction: string; asset: string; amount: string; state: string; counterparty: string; signature: string }[]> {
  await go(instance, "activity");
  await tid(instance.page, "activity-refresh").click();
  await instance.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced", null, { timeout: 300_000 });
  await tid(instance.page, "activity-refresh").click();
  await instance.page.waitForTimeout(500);
  return instance.page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="activity-row"]')].map((row) => {
      const cell = (key: string) => row.querySelector<HTMLElement>(`[data-testid="activity-${key}"]`)?.textContent ?? "";
      return { direction: cell("direction"), asset: cell("asset"), amount: cell("amount"), state: cell("state"), counterparty: cell("counterparty"), signature: cell("signature") };
    }),
  );
}

/** Clicks an operation's submit button and waits for its outcome: confirmed, pending, failed, or an error. */
async function submit(instance: Instance, name: "shield" | "send" | "unshield", fill: Record<string, string>, timeout = 600_000): Promise<{ phase: string; status: string; error: string; code: string; signature: string }> {
  const page = instance.page;
  for (const [id, text] of Object.entries(fill)) {
    const field = tid(page, id);
    if ((await field.evaluate((node) => node.tagName)) === "SELECT") await field.selectOption(text);
    else await field.fill(text);
  }
  await page.evaluate(() => {
    const status = document.querySelector<HTMLElement>('[data-testid="operation-status"]')!;
    status.dataset["phase"] = "";
    const error = document.querySelector<HTMLElement>('[data-testid="error"]')!;
    error.hidden = true;
    error.dataset["code"] = "";
  });
  await tid(page, `${name}-submit`).click();
  await page.waitForFunction(
    () => {
      const phase = document.querySelector<HTMLElement>('[data-testid="operation-status"]')?.dataset["phase"] ?? "";
      const error = document.querySelector<HTMLElement>('[data-testid="error"]')!;
      return ["confirmed", "pending", "failed"].includes(phase) || (!error.hidden && (error.dataset["code"] ?? "") !== "");
    },
    null,
    { timeout },
  );
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid$="-submit"]:disabled'), null, { timeout: 60_000 }).catch(() => undefined);
  return page.evaluate(() => {
    const status = document.querySelector<HTMLElement>('[data-testid="operation-status"]')!;
    const error = document.querySelector<HTMLElement>('[data-testid="error"]')!;
    const text = status.textContent ?? "";
    return { phase: status.dataset["phase"] ?? "", status: text, error: error.hidden ? "" : (error.textContent ?? ""), code: error.hidden ? "" : (error.dataset["code"] ?? ""), signature: /([1-9A-HJ-NP-Za-km-z]{64,88})/.exec(text)?.[1] ?? "" };
  });
}

/** Creates a wallet through Onboarding; returns the phrase shown (kept in memory only) and the address. */
async function createWallet(instance: Instance): Promise<{ phrase: string; address: string }> {
  const page = instance.page;
  await tid(page, "onboarding-create").click();
  await tid(page, "create-password").fill(PASSWORD);
  await tid(page, "create-password-repeat").fill(PASSWORD);
  await tid(page, "create-submit").click();
  await tid(page, "phrase").waitFor({ state: "visible", timeout: 120_000 });
  const phrase = (await tid(page, "phrase").textContent()) ?? "";
  await tid(page, "phrase-confirm").click();
  run.screenEntries.push({ instance: instance.name, screen: "home", at: Date.now() });
  await page.waitForFunction(() => (document.querySelector('[data-testid="private-address"]')?.textContent ?? "").startsWith("b2:"), null, { timeout: 120_000 });
  return { phrase, address: (await tid(page, "private-address").textContent()) ?? "" };
}

async function unlock(instance: Instance, password = PASSWORD): Promise<void> {
  await tid(instance.page, "screen-unlock").waitFor({ state: "visible", timeout: 120_000 });
  await tid(instance.page, "unlock-password").fill(password);
  await tid(instance.page, "unlock-submit").click();
  run.screenEntries.push({ instance: instance.name, screen: "home", at: Date.now() });
  await instance.page.waitForFunction(() => (document.querySelector('[data-testid="private-address"]')?.textContent ?? "").startsWith("b2:"), null, { timeout: 120_000 });
}

/** An HTTP proxy to the validator that records each JSON-RPC method and may answer some itself. */
async function rpcProxy(port: number, mode: { failStatuses: boolean; hideListingAfterSend?: boolean }, seen: { method: string; body: string; at: number }[]): Promise<Server> {
  const target = run.endpoints.solanaRpcUrl;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let method = "";
      try {
        method = (JSON.parse(body) as { method?: string }).method ?? "";
      } catch {
        // not JSON-RPC
      }
      seen.push({ method, body, at: Date.now() });
      const afterSend = seen.some((entry) => entry.method === "sendTransaction");
      if ((mode.failStatuses && method === "getSignatureStatuses") || (mode.hideListingAfterSend && afterSend && method === "getSignaturesForAddress")) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      try {
        const upstream = await fetch(target, { method: "POST", headers: { "content-type": "application/json" }, body });
        response.writeHead(upstream.status, { "content-type": "application/json" });
        response.end(await upstream.text());
      } catch (error) {
        response.writeHead(502);
        response.end(String(error));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return server;
}

const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

/** The public account's address: SLIP-0010 at m/44'/501'/0'/1' (the app's PUBLIC_ACCOUNT_PATH). */
async function publicAccountOf(phrase: string): Promise<{ address: string; secret: Uint8Array }> {
  const secret = slip10Ed25519(bip39Seed(phrase), [44 + HARDENED, 501 + HARDENED, HARDENED, 1 + HARDENED]);
  const signer = await (await import("@solana/kit")).createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(secret));
  return { address: signer.address, secret };
}

/** The BIP39 seed of a phrase (PBKDF2-HMAC-SHA512, 2048 rounds, empty passphrase). */
function bip39Seed(phrase: string): Uint8Array {
  return pbkdf2(sha512, new TextEncoder().encode(phrase.normalize("NFKD")), new TextEncoder().encode("mnemonic"), { c: 2048, dkLen: 64 });
}

/** Every secret of a seed a message must not carry: phrase, seed, private keys, viewing and spend secrets, up to index 30. */
async function secretNeedles(label: string, phrase: string, wallet: B2Wallet): Promise<Needle[]> {
  const words = phrase.split(" ");
  const seed = bip39Seed(phrase);
  const needles: Needle[] = [
    { name: `${label} phrase`, forms: [phrase, words.slice(0, 4).join(" "), ...words.slice(0, -1).map((word, index) => `${word} ${words[index + 1]}`)] },
    { name: `${label} seed`, forms: encodings(seed) },
  ];
  needles.push({ name: `${label} public account private key`, forms: encodings((await publicAccountOf(phrase)).secret) });
  for (let index = 0; index <= 30; index++) needles.push({ name: `${label} Solana private key i=${index}`, forms: encodings(slip10Ed25519(seed, [44 + HARDENED, 501 + HARDENED, index + HARDENED, HARDENED])) });
  needles.push(...(await seedNeedles(label, phrase, wallet)).filter((needle) => /secret|view material|mnemonic/.test(needle.name)));
  return needles;
}

/** Every file under `dir` with its bytes. */
async function filesUnder(dir: string): Promise<{ path: string; bytes: Buffer }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const files: { path: string; bytes: Buffer }[] = [];
  for (const entry of entries) if (entry.isFile()) files.push({ path: relative(dir, join(entry.parentPath, entry.name)), bytes: await readFile(join(entry.parentPath, entry.name)).catch(() => Buffer.alloc(0)) });
  return files;
}

/** Which of `needles` (text forms and raw bytes) occur in `files`. */
function scan(files: readonly { path: string; bytes: Buffer }[], needles: readonly Needle[], raw: readonly { name: string; bytes: Uint8Array }[]): { path: string; names: string[] }[] {
  const hits: { path: string; names: string[] }[] = [];
  for (const file of files) {
    const text = file.bytes.toString("latin1");
    const names = [...found(text, needles), ...raw.filter((entry) => file.bytes.indexOf(Buffer.from(entry.bytes)) >= 0).map((entry) => entry.name)];
    if (names.length > 0) hits.push({ path: file.path, names });
  }
  return hits;
}

describe("b2 desktop app, milestone 10: an Electron shell around b2-core", () => {
  beforeAll(async () => {
    await rm(EVIDENCE_DIR, { recursive: true, force: true });
    await mkdir(EVIDENCE_DIR, { recursive: true });
    run.temp = await mkdtemp(join(tmpdir(), "b2-m10-"));
    run.cleanups.push(() => rm(run.temp, { recursive: true, force: true }));
    run.endpoints = endpointsFromEnv();
    run.conn = await connect({ endpoints: run.endpoints });
    run.tokens = await loadTokens();
    const sponsor = (await import("@solana/kit")).createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(await readFile(SPONSOR_FILE, "utf8")) as number[]));
    await capture((await airdrop(run.conn, (await sponsor).address, 100n * LAMPORTS)).signature, "0", "airdrop-sponsor");
    run.profiles = { a: join(run.temp, "profile-a"), b: join(run.temp, "profile-b"), restored: join(run.temp, "profile-restored") };
    const report = run.report;
    report.plan("1", "Regression", "Every test of milestones 1 to 9 passes in this run (as there, milestone 7 test 7b, milestone 8 test 9 and milestone 9 tests 4 and 5 may be not run).");
    report.plan("2", "First run", "Create a wallet with a password: the 24-word phrase is shown once; after confirming it, Home shows a b2: address and zero balances. The user-data folder holds an encrypted wallet file; neither that folder nor any log holds a two-word sequence of the phrase or the seed's bytes.");
    report.plan("3", "Lock and unlock", "A wrong password gives WRONG_PASSWORD; the right one gives the same address; while locked, every wallet call (address, public account, balances, shield, send, unshield, history) fails with LOCKED.");
    report.plan("4", "Restore", "On a clean profile, restoring from the phrase gives the same private address and the same public account and, after a sync, the same balances and history.");
    report.plan("5", "Full flow through the interface", "Two instances on separate profiles. A's public account is funded (2 SOL, 100,000 units of mint A); A shields 200,000,000 lamports and 60,000 units, sends 50,000,000 and 20,000 to B's address; B sees both arrive and unshields 10,000,000 lamports and 5,000 units to a fresh public address. Both sides' balances and Activity equal the test's own record.");
    report.plan("6", "Renderer isolation", "In the renderer, Node globals and require do not exist and only the bridged API is present; navigating to an outside address, opening a window and fetching from the network are blocked; the API surface equals the recorded list.");
    report.plan("7", "Secrets and the bridge", "Every message between renderer and engine in tests 2 to 5: the phrase appears only in the answer to wallet creation and in the restore request; no seed, private key, viewing secret or spend secret appears anywhere. The renderer holds the phrase in no state after confirming or restoring, writes nothing to its storage and never puts it on the clipboard.");
    report.plan("8", "Requests", "Every network request of the app during test 5 goes to the validator RPC, the loopback pool prover or, while shielding only, the indexer. Outside shielding none names a wallet value except the finished transaction, status checks by its signature and the agreed public-account reads (which name only the public account). The RPC setting refuses a non-loopback URL with NETWORK_EGRESS_BLOCKED.");
    report.plan("9", "Failures", "(a) With the RPC down at start the app shows a clear message and recovers when it returns. (b) With the pool prover killed during a proof the send fails with a message and the funds are still spendable. (c) Quitting while a transfer is unconfirmed (no status and no listing reach the app): after a restart it resolves on sync, and it was sent once.");
    report.plan("10", "Packaging (evidence)", "One command builds an unsigned bundle for this operating system with both prover binaries inside; the packaged app passes a smoke test (create a wallet, see the address); bundle size, time from launch to the unlock screen and from unlock to a ready balance.");
  }, 300_000);

  afterAll(async () => {
    for (const instance of [...run.instances]) await close(instance).catch(() => undefined);
    for (const cleanup of run.cleanups.reverse()) await cleanup();
    const rows = run.report.rows.map((row) => ({ ...row, status: row.status === "blocked" ? (/^not run/.test(row.actual) ? "not run" : "fail") : row.status }));
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    run.report.section("Deviations", run.deviations.length + run.notMeasured.length === 0 ? "none" : [...run.deviations, ...run.notMeasured.map((entry) => `Not measured: ${entry}`)].map((entry) => `- ${entry}`).join("\n"));
    const header = [
      "## Milestone 10 · desktop app shell",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5", "6", "7", "8", "9"])}; evidence ${statusOf(["10"])}. No STOP condition was hit.`,
      "",
      `Generated on ${new Date().toISOString()}. Localnet only, test keys only. The app (Electron ${await readFile(join(APP, "node_modules", "electron", "package.json"), "utf8").then((text) => (JSON.parse(text) as { version: string }).version)}) is driven through Playwright's Electron support. Evidence: ${run.evidence.length} transaction files in [\`evidence/m10/\`](evidence/m10/) and the JSON files named in each row. Status is pass, fail or not run.`,
    ].join("\n");
    await run.report.write(SECTION_PATH, header);
    const statusById = new Map(rows.map((row) => [row.id, row.status]));
    const text = (await readFile(SECTION_PATH, "utf8"))
      .split("\n")
      .map((line) => {
        const match = /^\| (\w+) \| .*\| \*\*blocked\*\* \|/.exec(line);
        return match ? line.replace("| **blocked** |", `| **${statusById.get(match[1]!)}** |`) : line;
      })
      .join("\n");
    await writeFile(SECTION_PATH, text);
  });

  it("1 · regression: milestones 1 to 9 pass in this run", { timeout: 120_000 }, async () => {
    run.test = "1";
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run through vitest's global setup");
      const allowed = new Set(["7:7b", "8:9", "9:4", "9:5"]);
      const results: string[] = [];
      const notRun: string[] = [];
      for (const milestone of ["1", "2", "3", "4", "5", "6", "7", "8", "9"]) {
        const file = join(runEvidenceDir(milestone), "report-section.md");
        if ((await stat(file)).mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 10 in this run`);
        const statuses = [...(await readFile(file, "utf8")).matchAll(/^\| (\w+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked|not run)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) {
          if (entry.status === "not run" && allowed.has(`${milestone}:${entry.id}`)) {
            notRun.push(`milestone ${milestone} test ${entry.id}`);
            continue;
          }
          expect(entry.status, `milestone ${milestone} test ${entry.id}`).toBe("pass");
        }
        results.push(`milestone ${milestone}: ${statuses.filter((entry) => entry.status === "pass").length}/${statuses.length} pass`);
      }
      await writeFile(join(EVIDENCE_DIR, "regression.json"), json({ results, notRun }));
      return {
        actual: `${results.join("; ")}${notRun.length > 0 ? ` (not run, as there: ${notRun.join(", ")})` : ""}.`,
        signatures: [],
        leakage: "As recorded in milestones 1 to 9.",
      };
    });
  });

  it("2 · first run: create a wallet", { timeout: 600_000 }, async () => {
    run.test = "2";
    await run.report.run("2", async () => {
      const a = await launch("A", run.profiles.a);
      await tid(a.page, "screen-onboarding").waitFor({ state: "visible", timeout: 120_000 });
      const started = performance.now();
      const created = await createWallet(a);
      const createMs = performance.now() - started;
      run.phrases.a = created.phrase;
      run.addresses.a = created.address;
      const words = created.phrase.split(" ");
      expect(words.length, "24 words").toBe(24);
      expect(created.address.startsWith("b2:")).toBe(true);
      const phraseAfter = await tid(a.page, "phrase").textContent();
      const phraseVisible = await tid(a.page, "screen-phrase").isVisible();
      await a.page.waitForFunction(() => document.querySelector('[data-testid="public-balance-SOL"]') !== null, null, { timeout: 120_000 });
      const privateBalances = await table(a.page, "private-balance");
      const publicBalances = await table(a.page, "public-balance");
      expect(phraseAfter, "the phrase is no longer in the page").toBe("");
      expect(phraseVisible).toBe(false);
      expect(privateBalances).toEqual({ SOL: "0" });
      expect(publicBalances).toEqual({ SOL: "0" });
      await harvest(a);
      const files = await filesUnder(run.profiles.a);
      const keystore = JSON.parse((files.find((file) => file.path === "wallet.b2key")?.bytes ?? Buffer.from("{}")).toString("utf8")) as { kdf?: { name: string; memoryKiB: number; passes: number }; cipher?: { name: string } };
      const wallet = await B2Wallet.open({ mnemonic: created.phrase, connection: run.conn, store: new MemoryStateStore() });
      const needles = (await secretNeedles("A", created.phrase, wallet)).filter((needle) => /phrase|seed/.test(needle.name));
      wallet.destroy();
      const seed = bip39Seed(created.phrase);
      const raw = [{ name: "A seed (raw bytes)", bytes: seed }];
      const logs = [...files.filter((file) => file.path.endsWith(".log")), { path: "(the app's stdout and stderr)", bytes: Buffer.from(a.output.join(""), "utf8") }];
      const hits = scan([...files, logs.at(-1)!], needles, raw);
      await writeFile(join(EVIDENCE_DIR, "first-run.json"), json({ files: files.map((file) => ({ path: file.path, bytes: file.bytes.length })), keystore: { kdf: keystore.kdf, cipher: keystore.cipher?.name }, logs: logs.map((file) => file.path), hits, createMs }));
      expect(keystore.kdf?.name).toBe("argon2id");
      expect(keystore.cipher?.name).toBe("aes-256-gcm");
      expect(hits, "phrase or seed found").toEqual([]);
      return {
        actual: `A 24-word phrase was shown once (the phrase screen is gone and its text empty after confirming); Home shows ${created.address.slice(0, 14)}… and private SOL 0, public SOL 0. Creating took ${s(createMs)} (Argon2id included). The user-data folder (${files.length} files, Electron's own included) holds \`wallet.b2key\` (argon2id ${keystore.kdf?.memoryKiB} KiB, ${keystore.kdf?.passes} passes; aes-256-gcm). No file there, no log (\`app.log\`) and nothing the app wrote to stdout or stderr holds any of the phrase's 23 two-word sequences, the phrase's first four words, or the 64-byte seed (raw, hex or base64).`,
        signatures: [],
        leakage: "None: nothing is sent at creation but the sync's chain-wide reads.",
      };
    });
  });

  it("3 · lock and unlock", { timeout: 600_000 }, async () => {
    run.test = "3";
    await run.report.run("3", async () => {
      const a = run.instances.find((instance) => instance.name === "A")!;
      await go(a, "settings");
      await tid(a.page, "settings-lock").click();
      await tid(a.page, "screen-unlock").waitFor({ state: "visible" });
      const locked = await a.page.evaluate(async () => {
        const api = (window as unknown as { b2: Record<string, (arg?: unknown) => Promise<{ ok: boolean; code?: string }>> }).b2;
        const calls: [string, unknown][] = [["address", undefined], ["publicAccount", undefined], ["balances", undefined], ["shield", { asset: "SOL", amount: "1" }], ["send", { to: "b2:x", asset: "SOL", amount: "1" }], ["unshield", { to: "11111111111111111111111111111111", asset: "SOL", amount: "1" }], ["history", undefined]];
        const out: Record<string, string> = {};
        for (const [name, arg] of calls) {
          const answer = await api[name]!(arg);
          out[name] = answer.ok ? "ok" : answer.code ?? "?";
        }
        return out;
      });
      await tid(a.page, "unlock-password").fill("not the password");
      await tid(a.page, "unlock-submit").click();
      await a.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="error"]')?.dataset["code"] === "WRONG_PASSWORD", null, { timeout: 120_000 });
      const wrong = { code: await tid(a.page, "error").getAttribute("data-code"), message: await tid(a.page, "error").textContent() };
      await unlock(a);
      const again = await tid(a.page, "private-address").textContent();
      await harvest(a);
      expect(Object.values(locked).every((code) => code === "LOCKED"), JSON.stringify(locked)).toBe(true);
      expect(wrong.code).toBe("WRONG_PASSWORD");
      expect(again).toBe(run.addresses.a);
      return {
        actual: `Locked from Settings: ${Object.entries(locked).map(([name, code]) => `${name} ${code}`).join(", ")}. A wrong password: WRONG_PASSWORD ("${wrong.message}"). The right one: the same address (${again?.slice(0, 14)}…).`,
        signatures: [],
        leakage: "None.",
      };
    });
  });

  it("5 · full flow through the interface, two instances", { timeout: 3_600_000 }, async () => {
    run.test = "5";
    await run.report.run("5", async () => {
      const a = run.instances.find((instance) => instance.name === "A")!;
      const b = await launch("B", run.profiles.b);
      await tid(b.page, "screen-onboarding").waitFor({ state: "visible", timeout: 120_000 });
      const createdB = await createWallet(b);
      run.phrases.b = createdB.phrase;
      run.addresses.b = createdB.address;
      const mint = run.tokens.mintA.address as string;
      await go(a, "home");
      await a.page.waitForFunction(() => (document.querySelector('[data-testid="public-address"]')?.textContent ?? "").length > 30, null, { timeout: 120_000 });
      const aPublic = (await tid(a.page, "public-address").textContent()) as Address;
      await capture((await airdrop(run.conn, aPublic, 2n * LAMPORTS)).signature, "5", "fund-A-public-SOL");
      await mintTestTokens(run.tokens.mintA, aPublic, 100_000n);
      const sent: { label: string; signature: string }[] = [];
      const step = async (instance: Instance, name: "shield" | "send" | "unshield", label: string, fill: Record<string, string>) => {
        await go(instance, name);
        if (name !== "send") await instance.page.waitForFunction((prefix) => document.querySelector(`[data-testid^="${prefix}-public-balance-"]`) !== null, name, { timeout: 120_000 });
        const select = `${name}-asset`;
        for (let attempt = 0; ; attempt++) {
          const listed = await instance.page
            .waitForFunction(([id, asset]) => [...document.querySelectorAll<HTMLOptionElement>(`[data-testid="${id}"] option`)].some((option) => option.value === asset), [select, fill[select]] as const, { timeout: 15_000 })
            .then(() => true, () => false);
          if (listed) break;
          if (attempt >= 8) throw new Error(`${label}: ${fill[select]} is not offered on ${name} (${await tid(instance.page, "error").textContent()})`);
          await go(instance, "home");
          await go(instance, name);
        }
        const outcome = await submit(instance, name, fill);
        if (outcome.phase !== "confirmed") throw new Error(`${label}: ${outcome.phase} ${outcome.code} ${outcome.error}`);
        sent.push({ label, signature: outcome.signature });
        return outcome;
      };
      await step(a, "shield", "A-shield-SOL", { "shield-asset": "SOL", "shield-amount": "0.2" });
      await step(a, "shield", "A-shield-token", { "shield-asset": mint, "shield-amount": "60000" });
      await syncedActivity(a);
      await step(a, "send", "A-send-SOL", { "send-to": run.addresses.b, "send-asset": "SOL", "send-amount": "0.05" });
      await step(a, "send", "A-send-token", { "send-to": run.addresses.b, "send-asset": mint, "send-amount": "20000" });
      const arrived = await syncedActivity(b);
      const destination = (await generateKeyPairSigner()).address;
      await go(b, "home");
      await step(b, "unshield", "B-unshield-SOL", { "unshield-to": destination, "unshield-asset": "SOL", "unshield-amount": "0.01" });
      await step(b, "unshield", "B-unshield-token", { "unshield-to": destination, "unshield-asset": mint, "unshield-amount": "5000" });
      const activityA = await syncedActivity(a);
      const activityB = await syncedActivity(b);
      await go(a, "home");
      await a.page.waitForFunction(() => document.querySelector('[data-testid^="public-balance-"]') !== null);
      await a.page.waitForTimeout(1000);
      await go(b, "home");
      await b.page.waitForTimeout(1500);
      const shown = {
        aPrivate: await table(a.page, "private-balance"),
        aPublic: await table(a.page, "public-balance"),
        bPrivate: await table(b.page, "private-balance"),
        bPublic: await table(b.page, "public-balance"),
      };
      const rpc = run.conn.client.solanaRpc;
      const tokenOf = async (owner: Address) => (await rpc.getTokenAccountsByOwner(owner, { mint: run.tokens.mintA.address }, { encoding: "jsonParsed", commitment: "confirmed" }).send()).value.map((account) => (account.account.data as unknown as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount)[0] ?? "0";
      const chain = {
        aPublicSol: (await rpc.getBalance(aPublic, { commitment: "confirmed" }).send()).value.toString(),
        aPublicToken: await tokenOf(aPublic),
        destinationSol: (await rpc.getBalance(destination, { commitment: "confirmed" }).send()).value.toString(),
        destinationToken: await tokenOf(destination),
      };
      const expected = {
        aPrivate: { SOL: "150000000", [mint]: "40000" },
        aPublic: { SOL: chain.aPublicSol, [mint]: "40000" },
        bPrivate: { SOL: "40000000", [mint]: "15000" },
        bPublic: { SOL: "0" },
        activityA: [`shield SOL 200000000`, `shield ${mint} 60000`, `sent SOL 50000000`, `sent ${mint} 20000`].sort(),
        activityB: [`received SOL 50000000`, `received ${mint} 20000`, `unshield SOL 10000000`, `unshield ${mint} 5000`].sort(),
        destination: { SOL: "10000000", token: "5000" },
      };
      const rows = (entries: { direction: string; asset: string; amount: string; state: string }[]) => entries.map((entry) => `${entry.direction} ${entry.asset} ${entry.amount}`).sort();
      for (const entry of sent) await capture(entry.signature, "5", entry.label);
      run.record = { mint, aPublic, destination, expected, shown, chain, activityA, activityB, arrivedAtB: arrived, sent };
      await harvest(a);
      await harvest(b);
      await writeFile(join(EVIDENCE_DIR, "full-flow.json"), json(run.record));
      expect(run.evidence.filter((entry) => sent.some((item) => item.signature === entry.signature)).every((entry) => entry.err === null)).toBe(true);
      expect(shown.aPrivate).toEqual(expected.aPrivate);
      expect(shown.aPublic).toEqual(expected.aPublic);
      expect(shown.bPrivate).toEqual(expected.bPrivate);
      expect(shown.bPublic).toEqual(expected.bPublic);
      expect(rows(activityA)).toEqual(expected.activityA);
      expect(rows(activityB)).toEqual(expected.activityB);
      expect([...activityA, ...activityB].every((entry) => entry.state === "confirmed")).toBe(true);
      expect({ SOL: chain.destinationSol, token: chain.destinationToken }).toEqual(expected.destination);
      return {
        actual: `Through the interface of two instances: A's public account funded with 2 SOL and 100,000 units of mint A; A shielded 200,000,000 lamports and 60,000 units, then sent 50,000,000 and 20,000 to B's address; B's Activity showed both arriving; B unshielded 10,000,000 lamports and 5,000 units to a fresh address, which holds ${chain.destinationSol} lamports and ${chain.destinationToken} units. Balances shown: A private SOL ${shown.aPrivate["SOL"]}, mint A ${shown.aPrivate[mint]}; A public SOL ${shown.aPublic["SOL"]} (the chain: ${chain.aPublicSol}), mint A ${shown.aPublic[mint]}; B private SOL ${shown.bPrivate["SOL"]}, mint A ${shown.bPrivate[mint]}; B public SOL ${shown.bPublic["SOL"]}. Activity: A ${rows(activityA).join("; ")}; B ${rows(activityB).join("; ")}, all confirmed. All equal the test's record.`,
        signatures: run.evidence.filter((entry) => sent.some((item) => item.signature === entry.signature)).map(ref),
        leakage: "Each transaction's public data as in milestone 8: a shield shows the public account it came from, an unshield the public account it paid; transfers inside the vault show neither.",
      };
    });
  });

  it("4 · restore on a clean profile (runs after test 5)", { timeout: 1_800_000 }, async () => {
    run.test = "4";
    await run.report.run("4", async () => {
      const a = run.instances.find((instance) => instance.name === "A")!;
      const r = await launch("R", run.profiles.restored);
      await tid(r.page, "screen-onboarding").waitFor({ state: "visible", timeout: 120_000 });
      await tid(r.page, "onboarding-restore").click();
      await tid(r.page, "restore-phrase").fill(run.phrases.a);
      await tid(r.page, "restore-password").fill(PASSWORD);
      await tid(r.page, "restore-submit").click();
      const fieldAfter = await tid(r.page, "restore-phrase").inputValue();
      run.screenEntries.push({ instance: "R", screen: "home", at: Date.now() });
      await r.page.waitForFunction(() => (document.querySelector('[data-testid="private-address"]')?.textContent ?? "").startsWith("b2:"), null, { timeout: 120_000 });
      const address = await tid(r.page, "private-address").textContent();
      const activityR = await syncedActivity(r);
      const activityA = await syncedActivity(a);
      await go(r, "home");
      await r.page.waitForTimeout(1500);
      await go(a, "home");
      await a.page.waitForTimeout(1500);
      const balancesR = await table(r.page, "private-balance");
      const balancesA = await table(a.page, "private-balance");
      const publicR = await tid(r.page, "public-address").textContent();
      const publicA = await tid(a.page, "public-address").textContent();
      const expectedPublic = (await publicAccountOf(run.phrases.a)).address;
      await harvest(r);
      await harvest(a);
      run.record["restoreFieldAfter"] = fieldAfter;
      const key = (entries: typeof activityR) => entries.map((entry) => `${entry.direction} ${entry.asset} ${entry.amount} ${entry.signature}`).sort();
      expect(address).toBe(run.addresses.a);
      expect(publicR).toBe(publicA);
      expect(publicR).toBe(expectedPublic);
      expect(balancesR).toEqual(balancesA);
      expect(key(activityR)).toEqual(key(activityA));
      expect(activityR.length).toBeGreaterThan(0);
      return {
        actual: `A clean profile restored from A's phrase shows the same private address (${address?.slice(0, 14)}…) and the same public account (${publicR}, the key at m/44'/501'/0'/1'). After a sync, the same private balances (${Object.entries(balancesR).map(([asset, amount]) => `${asset} ${amount}`).join(", ")}) and the same ${activityR.length} Activity entries, signature for signature.`,
        signatures: [],
        leakage: "None beyond the sync's chain-wide reads.",
      };
    });
  });

  it("6 · renderer isolation", { timeout: 300_000 }, async () => {
    run.test = "6";
    await run.report.run("6", async () => {
      // A throwaway instance: a blocked navigation leaves its page in a state the later tests should not inherit.
      const a = await launch("N", join(run.temp, "profile-isolation"));
      await tid(a.page, "screen-onboarding").waitFor({ state: "visible", timeout: 120_000 });
      const inRenderer = await a.page.evaluate(async () => {
        const names = ["require", "process", "module", "exports", "Buffer", "global", "__dirname", "__filename", "setImmediate", "electron", "ipcRenderer"];
        const present = names.filter((name) => (globalThis as Record<string, unknown>)[name] !== undefined);
        const api = Object.keys((window as unknown as { b2: object }).b2).sort();
        const opened = window.open("https://example.com/");
        const fetched = await fetch("https://example.com/").then(() => "loaded", (error: Error) => `blocked (${error.message})`);
        const script = document.createElement("script");
        script.textContent = "window.__inline = 1";
        document.body.append(script);
        const inline = (window as unknown as { __inline?: number }).__inline === 1;
        return { present, api, opened: opened === null ? "null" : "a window", fetched, inline, csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") ?? null };
      });
      const before = a.page.url();
      await a.page.evaluate(() => {
        location.href = "https://example.com/";
      });
      await a.page.waitForTimeout(1500);
      const afterNavigation = a.page.url();
      const windows = a.app.windows().length;
      // The preferences the window was created with (Electron 45 has no getter for them).
      const preferences = await a.app.evaluate(() => (globalThis as unknown as { __b2Test: { webPreferences: { contextIsolation: boolean; nodeIntegration: boolean; sandbox: boolean; devTools: boolean } } }).__b2Test.webPreferences);
      await close(a);
      const outside = run.rendererRequests.filter((request) => !request.url.startsWith("app://b2/") && !request.url.startsWith("devtools://"));
      await writeFile(join(EVIDENCE_DIR, "isolation.json"), json({ inRenderer, before, afterNavigation, windows, preferences, rendererRequests: run.rendererRequests.length, outside }));
      expect(inRenderer.present).toEqual([]);
      expect(inRenderer.api).toEqual(RECORDED_API);
      expect(inRenderer.opened).toBe("null");
      expect(inRenderer.fetched.startsWith("blocked")).toBe(true);
      expect(inRenderer.inline, "an inline script runs despite the CSP").toBe(false);
      expect(afterNavigation).toBe(before);
      expect(windows).toBe(1);
      expect(preferences).toMatchObject({ contextIsolation: true, nodeIntegration: false, sandbox: true });
      expect(outside.filter((request) => !request.url.startsWith("https://example.com/")), "renderer requests outside app://b2/").toEqual([]);
      return {
        actual: `In the renderer none of ${["require", "process", "module", "exports", "Buffer", "global", "__dirname", "__filename", "setImmediate", "electron", "ipcRenderer"].join(", ")} exists; \`window.b2\` has exactly the recorded ${RECORDED_API.length} members (${RECORDED_API.join(", ")}). Navigating to https://example.com/ left the page at ${afterNavigation}; window.open returned null and the app still has ${windows} window; a fetch of https://example.com/ was ${inRenderer.fetched}; an inline script did not run (CSP \`${inRenderer.csp}\`, also sent as a header). Window preferences: context isolation ${preferences.contextIsolation}, Node integration ${preferences.nodeIntegration}, sandbox ${preferences.sandbox}. Every one of the renderer's ${run.rendererRequests.length} requests over tests 2 to 6 was for its own app://b2/ files, but the blocked example.com attempts of this test.`,
        signatures: [],
        leakage: "None.",
      };
    });
  });

  it("7 · secrets and the bridge", { timeout: 300_000 }, async () => {
    run.test = "7";
    await run.report.run("7", async () => {
      const needles: { owner: string; needle: Needle }[] = [];
      for (const [owner, phrase] of [["A", run.phrases.a], ["B", run.phrases.b]] as const) {
        const wallet = await B2Wallet.open({ mnemonic: phrase, connection: run.conn, store: new MemoryStateStore() });
        for (const needle of await secretNeedles(owner, phrase, wallet)) needles.push({ owner, needle });
        wallet.destroy();
      }
      const messages = run.ipc.filter((entry) => ["2", "3", "4", "5"].includes(entry.test));
      const allowed = (entry: IpcEntry, owner: string, name: string) =>
        (name.endsWith("phrase") || name.endsWith("mnemonic")) && ((entry.channel === "create" && entry.direction === "answer" && ((owner === "A" && entry.instance === "A") || (owner === "B" && entry.instance === "B"))) || (entry.channel === "restore" && entry.direction === "request" && owner === "A" && entry.instance === "R"));
      const hits: { instance: string; channel: string; direction: string; names: string[] }[] = [];
      const carriers: string[] = [];
      for (const entry of messages) {
        const names = needles.filter(({ needle }) => found(entry.payload, [needle]).length > 0);
        const bad = names.filter(({ owner, needle }) => !allowed(entry, owner, needle.name)).map(({ needle }) => needle.name);
        if (names.length > 0 && bad.length === 0) carriers.push(`${entry.instance} ${entry.channel} ${entry.direction}`);
        if (bad.length > 0) hits.push({ instance: entry.instance, channel: entry.channel, direction: entry.direction, names: bad });
      }
      // The renderer's own state: its DOM, storage and the clipboard, in every instance still open.
      const renderer: Record<string, unknown>[] = [];
      for (const instance of run.instances) {
        const state = await instance.page.evaluate(async () => ({
          html: document.documentElement.outerHTML,
          values: [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")].map((field) => field.value),
          localStorage: localStorage.length,
          sessionStorage: sessionStorage.length,
          indexedDb: (await indexedDB.databases()).length,
        }));
        const clipboard = await instance.app.evaluate(({ clipboard }) => clipboard.readText());
        const text = [state.html, ...state.values, clipboard].join("\n");
        const named = needles.filter(({ needle }) => found(text, [needle]).length > 0).map(({ owner, needle }) => `${owner}: ${needle.name}`);
        renderer.push({ instance: instance.name, localStorage: state.localStorage, sessionStorage: state.sessionStorage, indexedDb: state.indexedDb, clipboardLength: clipboard.length, named });
      }
      await writeFile(join(EVIDENCE_DIR, "bridge.json"), json({ messages: messages.length, byChannel: Object.entries(messages.reduce<Record<string, number>>((out, entry) => ({ ...out, [`${entry.channel} ${entry.direction}`]: (out[`${entry.channel} ${entry.direction}`] ?? 0) + 1 }), {})), needles: needles.length, phraseCarriers: carriers, hits, renderer, restoreFieldAfterSending: (run.record["restoreFieldAfter"] as string | undefined)?.length ?? null }));
      expect(hits, "secrets in messages they may not be in").toEqual([]);
      expect([...carriers].sort()).toEqual(["A create answer", "B create answer", "R restore request"]);
      expect(renderer.every((entry) => (entry["named"] as string[]).length === 0 && entry["localStorage"] === 0 && entry["sessionStorage"] === 0 && entry["indexedDb"] === 0), JSON.stringify(renderer)).toBe(true);
      expect(run.record["restoreFieldAfter"]).toBe("");
      return {
        actual: `${messages.length} messages between renderer and engine in tests 2 to 5 (requests, answers and progress events of instances A, B and R), searched for ${needles.length} secrets of both seeds (the phrase and its 23 two-word sequences, the seed, the Solana private keys, viewing secrets and vault secrets up to index 30, the address secret and view material). The phrase occurs in exactly ${carriers.length} messages: ${carriers.join(", ")}; no other secret occurs in any message. The renderers (${renderer.map((entry) => entry["instance"]).join(", ")}): no secret in the page, its fields or the clipboard; localStorage, sessionStorage and IndexedDB empty; the restore field was empty right after the request was sent.`,
        signatures: [],
        leakage: "None.",
      };
    });
  });

  it("8 · requests during the full flow", { timeout: 600_000 }, async () => {
    run.test = "8";
    await run.report.run("8", async () => {
      const record = run.record as { aPublic: string; sent: { signature: string }[] };
      const needles: Needle[] = [];
      const coins: FoundVaultUtxo[] = [];
      const publicOf: Record<string, string> = {};
      for (const [owner, phrase] of [["A", run.phrases.a], ["B", run.phrases.b]] as const) {
        const wallet = await B2Wallet.open({ mnemonic: phrase, connection: run.conn, store: new MemoryStateStore() });
        needles.push(...(await seedNeedles(owner, phrase, wallet)));
        coins.push(...(await wallet.vaultUtxos()));
        publicOf[owner] = (await publicAccountOf(phrase)).address;
        needles.push({ name: `${owner} public account`, forms: [publicOf[owner]!] });
        wallet.destroy();
      }
      for (const coin of coins) needles.push(...(await coinNeedles(run.conn, coin)));
      const own = new Set(record.sent.map((entry) => entry.signature));
      // Operation windows from the engine's own progress events.
      const windows: { instance: string; operation: string; from: number; to: number }[] = [];
      for (const instance of ["A", "B"]) {
        let open: { operation: string; from: number } | undefined;
        for (const entry of run.ipc.filter((item) => item.test === "5" && item.instance === instance && item.direction === "event")) {
          const event = JSON.parse(entry.payload) as { type: string; operation?: string; phase?: string };
          if (event.type !== "operation") continue;
          if (event.phase === "building") open = { operation: event.operation!, from: entry.at };
          else if (open && ["confirmed", "pending", "failed"].includes(event.phase ?? "")) {
            windows.push({ instance, operation: open.operation, from: open.from, to: entry.at });
            open = undefined;
          }
        }
      }
      const within = (entry: NetEntry, operations: readonly string[]) => windows.some((window) => window.instance === entry.instance && operations.includes(window.operation) && entry.at >= window.from && entry.at <= window.to);
      const requests = run.net.filter((entry) => entry.test === "5");
      const classified = requests.map((entry) => {
        let method = "";
        let params: unknown[] = [];
        try {
          const body = JSON.parse(entry.body) as { method?: string; params?: unknown[] };
          method = body.method ?? "";
          params = body.params ?? [];
        } catch {
          // not JSON-RPC
        }
        let kind = "other";
        if (entry.url.startsWith(run.endpoints.solanaRpcUrl)) kind = (method === "getBalance" || method === "getTokenAccountsByOwner") && params[0] === publicOf[entry.instance] ? "public account read" : `validator RPC: ${method}`;
        else if (entry.url.startsWith(run.endpoints.indexerUrl)) kind = "indexer";
        else if (/^http:\/\/127\.0\.0\.1:\d+\/(prove|health)/.test(entry.url)) kind = "loopback pool prover";
        const shielding = within(entry, ["shield"]);
        const exempt = method === "sendTransaction" || (method === "getSignatureStatuses" && Array.isArray(params[0]) && (params[0] as unknown[]).every((signature) => own.has(String(signature)))) || kind === "loopback pool prover" || shielding;
        const searched = kind === "public account read" ? needles.filter((needle) => needle.name !== `${entry.instance} public account`) : needles;
        return { entry, kind, method, shielding, names: exempt ? [] : found(entry.body, searched) };
      });
      const tally = Object.entries(classified.reduce<Record<string, number>>((out, item) => ({ ...out, [item.kind]: (out[item.kind] ?? 0) + 1 }), {})).sort(([x], [y]) => x.localeCompare(y));
      const bad = classified.filter((item) => item.kind === "other" || (item.kind === "indexer" && !item.shielding));
      const named = classified.filter((item) => item.names.length > 0);
      const indexerCalls = classified.filter((item) => item.kind === "indexer");
      const publicReads = classified.filter((item) => item.kind === "public account read");
      const duringSpend = publicReads.filter((item) => within(item.entry, ["send", "unshield"]));
      const unprompted = publicReads.filter((item) => !run.screenEntries.some((screen) => screen.instance === item.entry.instance && item.entry.at >= screen.at && item.entry.at - screen.at < 15_000));
      // Control: a request naming A's private address is reported.
      const control = found(JSON.stringify({ method: "getAccountInfo", params: [run.addresses.a] }), needles);
      // The RPC setting refuses an outside address.
      const b = run.instances.find((instance) => instance.name === "B")!;
      await go(b, "settings");
      await tid(b.page, "settings-rpc").fill("https://api.mainnet-beta.solana.com");
      await tid(b.page, "settings-rpc-save").click();
      await b.page.waitForFunction(() => (document.querySelector<HTMLElement>('[data-testid="error"]')?.dataset["code"] ?? "") !== "", null, { timeout: 30_000 });
      const refused = await tid(b.page, "error").getAttribute("data-code");
      await writeFile(join(EVIDENCE_DIR, "requests.json"), json({ total: requests.length, tally, bad: bad.map((item) => ({ url: item.entry.url, method: item.method })), named: named.map((item) => ({ kind: item.kind, method: item.method, names: item.names })), indexerCalls: indexerCalls.map((item) => ({ method: item.method, at: item.entry.at })), windows, publicReads: publicReads.length, duringSpend: duringSpend.length, unprompted: unprompted.length, control, refused, needles: needles.length, coins: coins.length }));
      expect(bad.map((item) => `${item.kind} ${item.entry.url} ${item.method}`)).toEqual([]);
      expect(named.map((item) => `${item.kind} ${item.method}: ${item.names.join(", ")}`)).toEqual([]);
      expect(duringSpend.length, "public-account reads while a send or unshield ran").toBe(0);
      expect(unprompted.length, "public-account reads not after Home, Shield, Unshield or Refresh").toBe(0);
      expect(control.length).toBeGreaterThan(0);
      expect(refused).toBe("NETWORK_EGRESS_BLOCKED");
      return {
        actual: `${requests.length} requests by the two engines during test 5: ${tally.map(([kind, count]) => `${count} × ${kind}`).join(", ")}. ${indexerCalls.length} to the indexer (shielding may use it; it did ${indexerCalls.length === 0 ? "not" : `${indexerCalls.length} times`}). Outside shielding none names any of ${needles.length} wallet values (keys, addresses and secrets of both seeds up to index 30, and the commitment, nullifier, nullifier PDA, R, one-time key and leaf index of their ${coins.length} vault UTXOs) except the finished transactions, the status checks by their signatures, the loopback pool prover's proving requests (each spend's witness, as in milestones 8 and 9) and the ${publicReads.length} public-account reads, which name only that instance's public account; none of those ran during a send or unshield, and each followed a Home, Shield or Unshield screen or Refresh. Control: a request naming A's private address is reported (${control.join(", ")}). Settings refused https://api.mainnet-beta.solana.com with ${refused}.`,
        signatures: [],
        leakage: "To the RPC: the chain-wide reads, each finished transaction and its status, and the public-account reads (which link this client to its public account). To the loopback pool prover: each spend's witness.",
      };
    });
  });

  it("9 · failures: RPC down, prover killed, quit while pending", { timeout: 3_600_000 }, async () => {
    run.test = "9";
    await run.report.run("9", async () => {
      // (a) The RPC is down at start, then returns.
      const port = 8893;
      const seenA: { method: string; body: string; at: number }[] = [];
      const c = await launch("C", join(run.temp, "profile-c"), { rpcUrl: `http://127.0.0.1:${port}` });
      await c.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="rpc-status"]')?.dataset["state"] === "down" && !document.querySelector<HTMLElement>('[data-testid="rpc-status"]')!.hidden, null, { timeout: 60_000 });
      const downMessage = await tid(c.page, "rpc-status").textContent();
      const back = await rpcProxy(port, { failStatuses: false }, seenA);
      const returned = Date.now();
      await c.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="rpc-status"]')?.hidden === true, null, { timeout: 60_000 });
      const recoveredMs = Date.now() - returned;
      await createWallet(c);
      await c.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced", null, { timeout: 300_000 });
      await close(c);
      await closeServer(back);

      // (b) The pool prover is killed while the send is proving.
      const a = run.instances.find((instance) => instance.name === "A")!;
      const before = await (async () => {
        await go(a, "home");
        await a.page.waitForTimeout(1500);
        return table(a.page, "private-balance");
      })();
      await go(a, "send");
      await tid(a.page, "send-to").fill(run.addresses.b);
      await tid(a.page, "send-asset").selectOption("SOL");
      await tid(a.page, "send-amount").fill("0.001");
      await a.page.evaluate(() => {
        document.querySelector<HTMLElement>('[data-testid="operation-status"]')!.dataset["phase"] = "";
        const error = document.querySelector<HTMLElement>('[data-testid="error"]')!;
        error.hidden = true;
        error.dataset["code"] = "";
      });
      await tid(a.page, "send-submit").click();
      await a.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="operation-status"]')?.dataset["phase"] === "proving", null, { timeout: 300_000 });
      const pid = await a.app.evaluate(() => (globalThis as unknown as { __b2Test: { proverPid(): number | undefined } }).__b2Test.proverPid());
      if (pid === undefined) throw new Error("no pool prover running");
      process.kill(pid, "SIGKILL");
      await a.page.waitForFunction(() => (document.querySelector<HTMLElement>('[data-testid="error"]')?.dataset["code"] ?? "") !== "" || document.querySelector<HTMLElement>('[data-testid="operation-status"]')?.dataset["phase"] === "confirmed", null, { timeout: 600_000 });
      const killed = { code: await tid(a.page, "error").getAttribute("data-code"), message: await tid(a.page, "error").textContent(), phase: await tid(a.page, "operation-status").getAttribute("data-phase") };
      await go(a, "home");
      await a.page.waitForTimeout(1500);
      const afterKill = await table(a.page, "private-balance");
      const restartedPid = await a.app.evaluate(() => (globalThis as unknown as { __b2Test: { proverPid(): number | undefined } }).__b2Test.proverPid());
      const retry = await (async () => {
        await go(a, "send");
        return submit(a, "send", { "send-to": run.addresses.b, "send-asset": "SOL", "send-amount": "0.001" });
      })();
      if (retry.signature) await capture(retry.signature, "9", "b-retry-after-prover-restart");
      await go(a, "home");
      await a.page.waitForTimeout(1500);
      const afterRetry = await table(a.page, "private-balance");

      // (c) Quit while a transfer is unconfirmed: the RPC (through a proxy) answers no status.
      const proxyPort = 8892;
      // No status answers, and once the transfer is submitted no tree listing either: nothing tells the app it landed.
      const mode = { failStatuses: true, hideListingAfterSend: true };
      const seen: { method: string; body: string; at: number }[] = [];
      const proxy = await rpcProxy(proxyPort, mode, seen);
      run.cleanups.push(() => closeServer(proxy));
      await go(a, "settings");
      await tid(a.page, "settings-rpc").fill(`http://127.0.0.1:${proxyPort}`);
      await tid(a.page, "settings-rpc-save").click();
      await unlock(a);
      await go(a, "send");
      const pending = await submit(a, "send", { "send-to": run.addresses.b, "send-asset": "SOL", "send-amount": "0.002" });
      await a.page.waitForTimeout(3000);
      const heldAtQuit = await a.page.evaluate(async () => {
        const answer = (await (window as unknown as { b2: { syncStatus(): Promise<{ ok: boolean; value?: { pending: string[] } }> } }).b2.syncStatus()) as { ok: boolean; value?: { pending: string[] } };
        return answer.value?.pending ?? [];
      });
      const pendingRows = heldAtQuit.filter((signature) => signature === pending.signature);
      const sendsBeforeQuit = seen.filter((entry) => entry.method === "sendTransaction").length;
      await close(a);
      mode.failStatuses = false;
      mode.hideListingAfterSend = false;
      const again = await launch("A", run.profiles.a);
      await unlock(again);
      const resolved = await syncedActivity(again);
      const row = resolved.find((entry) => entry.signature === pending.signature);
      const sendsTotal = seen.filter((entry) => entry.method === "sendTransaction").length;
      await go(again, "home");
      await again.page.waitForTimeout(1500);
      const afterResolve = await table(again.page, "private-balance");
      if (pending.signature) await capture(pending.signature, "9", "c-sent-while-statuses-fail");
      // Back to the validator itself.
      await go(again, "settings");
      await tid(again.page, "settings-rpc").fill(run.endpoints.solanaRpcUrl);
      await tid(again.page, "settings-rpc-save").click();
      await unlock(again);
      await harvest(again);
      const evidence = { a: { downMessage, recoveredMs }, b: { before, killed, afterKill, pid, restartedPid, retry: { phase: retry.phase, signature: retry.signature }, afterRetry }, c: { pending: { phase: pending.phase, signature: pending.signature, code: pending.code }, heldAtQuit: heldAtQuit.length, sendsBeforeQuit, sendsTotal, row, afterResolve } };
      await writeFile(join(EVIDENCE_DIR, "failures.json"), json(evidence));
      const sol = (balances: Record<string, string>) => BigInt(balances["SOL"] ?? "0");
      expect(downMessage).toMatch(/Cannot reach the Solana RPC/);
      expect(killed.code).toBe("PROVER_UNAVAILABLE");
      expect(afterKill).toEqual(before);
      expect(restartedPid !== undefined && restartedPid !== pid).toBe(true);
      expect(retry.phase).toBe("confirmed");
      expect(sol(afterRetry)).toBe(sol(before) - 1_000_000n);
      expect(pending.phase).toBe("pending");
      expect(pendingRows.length).toBeGreaterThan(0);
      expect(row?.state).toBe("confirmed");
      expect(sendsBeforeQuit).toBe(1);
      expect(sendsTotal).toBe(1);
      expect(sol(afterResolve)).toBe(sol(afterRetry) - 2_000_000n);
      return {
        actual: `(a) Started with its RPC down: the app showed "${downMessage}"; ${s(recoveredMs)} after the RPC came back the message was gone, and a wallet was created and synced. (b) The pool prover (pid ${pid}) was killed while the send was proving: the send failed with ${killed.code} ("${killed.message}"); private balances unchanged (${Object.entries(afterKill).map(([asset, amount]) => `${asset} ${amount}`).join(", ")}); the prover was started again (pid ${restartedPid}) and the same send then landed. (c) Behind an RPC proxy answering no signature status, a send of 2,000,000 lamports was reported pending (CONFIRM_UNKNOWN); once it was submitted the proxy also refused the tree listing, so the wallet still held it as pending when the app was quit (its sync status listed the signature). The proxy was set to answer again; after a restart and unlock the first sync resolved it, and Activity showed it confirmed. sendTransaction went through the proxy ${sendsTotal} time in all (${sendsBeforeQuit} before the quit); the balance fell by 2,000,000 once.`,
        signatures: run.evidence.filter((entry) => entry.file.includes("-t9-")).map(ref),
        leakage: "None beyond each transaction's public data.",
      };
    });
  });

  it("10 · packaging (evidence)", { timeout: 3_600_000 }, async () => {
    run.test = "10";
    await run.report.run("10", async () => {
      const started = performance.now();
      await execFileAsync("pnpm", ["--filter", "b2-desktop", "package"], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, timeout: 3_000_000 });
      const buildMs = performance.now() - started;
      const bundle = join(APP, "out", `B2-${process.platform}-${process.arch}`, "B2.app");
      const executable = join(bundle, "Contents", "MacOS", "B2");
      const resources = join(bundle, "Contents", "Resources");
      const binaries = await readdir(join(resources, "bin"));
      const bytes = Number(spawnSync("du", ["-sk", bundle]).stdout.toString().split("\t")[0]) * 1024;
      const profile = join(run.temp, "profile-packaged");
      const first = await launch("P", profile, { executablePath: executable, args: [] });
      await tid(first.page, "screen-onboarding").waitFor({ state: "visible", timeout: 120_000 });
      const smoke = await createWallet(first);
      const devTools = await first.app.evaluate(async ({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0]!.webContents;
        contents.openDevTools();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return contents.isDevToolsOpened();
      });
      const packaged = await first.app.evaluate(({ app }) => app.isPackaged);
      await close(first);
      const launchStarted = performance.now();
      const second = await launch("P", profile, { executablePath: executable, args: [] });
      await tid(second.page, "screen-unlock").waitFor({ state: "visible", timeout: 120_000 });
      const toUnlockScreen = performance.now() - launchStarted;
      const unlockStarted = performance.now();
      await tid(second.page, "unlock-password").fill(PASSWORD);
      await tid(second.page, "unlock-submit").click();
      await second.page.waitForFunction(() => document.querySelector('[data-testid="private-balance-SOL"]') !== null && document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced", null, { timeout: 300_000 });
      const toReadyBalance = performance.now() - unlockStarted;
      await close(second);
      const measured = { buildMs, bundle: relative(ROOT, bundle), bytes, binaries, devToolsOpened: devTools, isPackaged: packaged, smokeAddress: smoke.address.slice(0, 14), toUnlockScreenMs: toUnlockScreen, toReadyBalanceMs: toReadyBalance };
      await writeFile(join(EVIDENCE_DIR, "packaging.json"), json(measured));
      expect(binaries.sort()).toEqual(["pool-prover", "vault-prover"]);
      expect(smoke.address.startsWith("b2:")).toBe(true);
      expect(packaged).toBe(true);
      expect(devTools, "developer tools open in the packaged app").toBe(false);
      return {
        actual: `\`pnpm --filter b2-desktop package\` built ${relative(ROOT, bundle)} (unsigned) in ${s(buildMs)}: ${mb(bytes)}, with bin/ holding ${binaries.join(" and ")}. The packaged app (app.isPackaged ${packaged}) created a wallet and showed ${smoke.address.slice(0, 14)}…; developer tools did not open (isDevToolsOpened ${devTools} after openDevTools). Relaunched with that wallet: ${s(toUnlockScreen)} from launch to the unlock screen, ${s(toReadyBalance)} from unlock to a ready balance (synced). One run each.`,
        signatures: [],
        leakage: "n/a",
      };
    });
  });
});
