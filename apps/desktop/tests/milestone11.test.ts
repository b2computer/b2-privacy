import { execFile, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import { DepositAsset, depositInstruction } from "@heliuslabs/spr/interface";
import { createKeyPairSignerFromBytes, generateKeyPairSigner, type Address, type Signature, type TransactionSigner } from "@solana/kit";
import { spawn } from "node:child_process";
import { decode } from "cborg";
import { B2Keys, B2Wallet, DEFAULT_VAULT_ARTIFACTS, DEFAULT_VAULT_CONFIG, MemoryStateStore, SOL, connect, endpointsFromEnv, generateMnemonic, type AssetName, type B2Connection, type B2Endpoints, type NetworkRequest } from "b2-core";
import { loadTokens, mintTestTokens, type TestTokens } from "../../../scripts/localnet-tokens.js";
import { airdrop, sendInstructions } from "../../../tests/helpers/chain.js";
import { ROOT, runEvidenceDir } from "../../../tests/helpers/paths.js";
import { Report, type SignatureRef } from "../../../tests/helpers/report.js";
import { ShieldedAccount } from "../../../packages/core/src/account.js";

const execFileAsync = promisify(execFile);
const APP = join(ROOT, "apps", "desktop");
const EVIDENCE_DIR = runEvidenceDir("11");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const ELECTRON = join(APP, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
const MAIN = join(APP, "dist", "main", "main.js");
const BUNDLE = join(APP, "out", `B2-${process.platform}-${process.arch}`, "B2.app");
const SPONSOR_FILE = join(APP, "tests", "fixtures", "m10-sponsor.json");
const PASSWORD = "localnet test password";
const LAMPORTS = 1_000_000_000n;
const json = (value: unknown) => `${JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry), 2)}\n`;
const s = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

interface Instance {
  readonly name: string;
  readonly app: ElectronApplication;
  readonly page: Page;
}

interface NetEntry {
  readonly instance: string;
  readonly test: string;
  readonly url: string;
  readonly method: string;
  readonly body: string;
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
  sponsor: undefined as unknown as TransactionSigner,
  report: new Report({ evidenceLink: "evidence/m11", heading: "###" }),
  instances: [] as Instance[],
  net: [] as NetEntry[],
  evidence: [] as Evidence[],
  deviations: [] as string[],
  cleanups: [] as (() => Promise<void> | void)[],
  temp: "",
  addresses: { c: "", d: "" },
  test: "0",
  t3b: undefined as undefined | { injected: { F: bigint; finalizedSlotInFile: string | null; highestListedSlot: string; newer: { signature: string; slot: string | null; inSnapshot: boolean }[]; above: string[]; firstInSnapshot: boolean; import: { accepted: boolean; rejection: string | null; status: string; fetched: number; utxo: string[]; nullifier: string[] }; freshBalances: string[] }; substitute: { transactions: number }; identical: boolean; liveBalances: string[] },
};

async function capture(signature: string, test: string, label: string): Promise<Evidence> {
  const tx = await run.conn.client.solanaRpc.getTransaction(signature as Signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
  if (!tx) throw new Error(`${signature} is not on chain`);
  const file = `${String(run.evidence.length + 1).padStart(2, "0")}-t${test}-${label}-${signature.slice(0, 8)}.json`;
  const entry: Evidence = { file, label, signature, slot: tx.slot.toString(), err: tx.meta?.err ?? null };
  run.evidence.push(entry);
  await writeFile(join(EVIDENCE_DIR, file), json({ ...entry, logs: tx.meta?.logMessages ?? [], fee: tx.meta?.fee ?? null, accountKeys: tx.transaction.message.accountKeys, computeUnits: tx.meta?.computeUnitsConsumed ?? null }));
  return entry;
}

const ref = (entry: Evidence): SignatureRef => ({ label: entry.label, signature: entry.signature, file: entry.file });

async function launch(name: string, profile: string, options: Readonly<{ executablePath?: string; args?: string[] }> = {}): Promise<Instance> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), B2_USER_DATA: profile, B2_SPONSOR_FILE: SPONSOR_FILE, B2_TEST_RECORD: "1", B2_INDEXER_URL: run.endpoints.indexerUrl, B2_RPC_URL: run.endpoints.solanaRpcUrl };
  delete env["ELECTRON_RUN_AS_NODE"];
  const app = await electron.launch({ executablePath: options.executablePath ?? ELECTRON, args: options.args ?? [MAIN], env, timeout: 120_000 });
  const page = await app.firstWindow();
  const instance = { name, app, page };
  run.instances.push(instance);
  return instance;
}

async function harvest(instance: Instance): Promise<void> {
  const taken = await instance.app.evaluate(() => {
    const record = (globalThis as unknown as { __b2Test: { record: { net: unknown[]; ipc: unknown[] } } }).__b2Test.record;
    record.ipc.splice(0);
    return record.net.splice(0);
  });
  for (const entry of taken as Omit<NetEntry, "instance" | "test">[]) run.net.push({ ...entry, instance: instance.name, test: run.test });
}

async function close(instance: Instance): Promise<void> {
  await harvest(instance).catch(() => undefined);
  await instance.app.close();
  run.instances = run.instances.filter((entry) => entry !== instance);
}

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function go(instance: Instance, screen: string): Promise<void> {
  await tid(instance.page, `nav-${screen}`).click();
  await tid(instance.page, `screen-${screen}`).waitFor({ state: "visible" });
  await instance.page.waitForFunction((id) => document.querySelector<HTMLElement>(`[data-testid="screen-${id}"]`)?.dataset["loaded"] === "true", screen, { timeout: 300_000 });
}

async function table(page: Page, prefix: string): Promise<Record<string, string>> {
  return page.evaluate((start) => Object.fromEntries([...document.querySelectorAll<HTMLElement>(`[data-testid^="${start}-"]`)].map((node) => [node.dataset["testid"]!.slice(start.length + 1), node.textContent ?? ""])), prefix);
}

async function syncedActivity(instance: Instance): Promise<{ direction: string; asset: string; amount: string; state: string }[]> {
  await go(instance, "activity");
  await tid(instance.page, "activity-refresh").click();
  await instance.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced", null, { timeout: 300_000 });
  await tid(instance.page, "activity-refresh").click();
  await instance.page.waitForTimeout(500);
  return instance.page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="activity-row"]')].map((row) => {
      const cell = (key: string) => row.querySelector<HTMLElement>(`[data-testid="activity-${key}"]`)?.textContent ?? "";
      return { direction: cell("direction"), asset: cell("asset"), amount: cell("amount"), state: cell("state") };
    }),
  );
}

async function submit(instance: Instance, name: "shield" | "send" | "unshield", fill: Record<string, string>): Promise<{ phase: string; code: string; error: string; signature: string }> {
  const page = instance.page;
  for (const [id, text] of Object.entries(fill)) {
    const field = tid(page, id);
    if ((await field.evaluate((node) => node.tagName)) === "SELECT") await field.selectOption(text);
    else await field.fill(text);
  }
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('[data-testid="operation-status"]')!.dataset["phase"] = "";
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
    { timeout: 600_000 },
  );
  await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid$="-submit"]:disabled'), null, { timeout: 60_000 }).catch(() => undefined);
  return page.evaluate(() => {
    const status = document.querySelector<HTMLElement>('[data-testid="operation-status"]')!;
    const error = document.querySelector<HTMLElement>('[data-testid="error"]')!;
    const text = status.textContent ?? "";
    return { phase: status.dataset["phase"] ?? "", code: error.hidden ? "" : (error.dataset["code"] ?? ""), error: error.hidden ? "" : (error.textContent ?? ""), signature: /([1-9A-HJ-NP-Za-km-z]{64,88})/.exec(text)?.[1] ?? "" };
  });
}

/** One operation through its screen, retrying until the asset is offered (assets appear once the public account's reads finish). */
async function step(instance: Instance, name: "shield" | "send" | "unshield", label: string, fill: Record<string, string>): Promise<string> {
  await go(instance, name);
  const select = `${name}-asset`;
  for (let attempt = 0; ; attempt++) {
    const listed = await instance.page
      .waitForFunction(([id, asset]) => [...document.querySelectorAll<HTMLOptionElement>(`[data-testid="${id}"] option`)].some((option) => option.value === asset), [select, fill[select]] as const, { timeout: 15_000 })
      .then(() => true, () => false);
    if (listed) break;
    if (attempt >= 8) throw new Error(`${label}: ${fill[select]} is not offered on ${name}`);
    await go(instance, "home");
    await go(instance, name);
  }
  const outcome = await submit(instance, name, fill);
  if (outcome.phase !== "confirmed") throw new Error(`${label}: ${outcome.phase} ${outcome.code} ${outcome.error}`);
  return outcome.signature;
}

async function createWallet(instance: Instance): Promise<string> {
  const page = instance.page;
  await tid(page, "screen-onboarding").waitFor({ state: "visible", timeout: 120_000 });
  await tid(page, "onboarding-create").click();
  await tid(page, "create-password").fill(PASSWORD);
  await tid(page, "create-password-repeat").fill(PASSWORD);
  await tid(page, "create-submit").click();
  await tid(page, "phrase").waitFor({ state: "visible", timeout: 120_000 });
  await tid(page, "phrase-confirm").click();
  await page.waitForFunction(() => (document.querySelector('[data-testid="private-address"]')?.textContent ?? "").startsWith("b2:"), null, { timeout: 120_000 });
  return (await tid(page, "private-address").textContent()) ?? "";
}

const proverPid = (instance: Instance) => instance.app.evaluate(() => (globalThis as unknown as { __b2Test: { proverPid(): number | undefined } }).__b2Test.proverPid());
const proverState = (instance: Instance) => instance.app.evaluate(() => (globalThis as unknown as { __b2Test: { proverState(): { state: string; restartsInWindow: number; exits: number } } }).__b2Test.proverState());

async function logged(): Promise<{ conn: B2Connection; log: NetworkRequest[] }> {
  const log: NetworkRequest[] = [];
  return { conn: await connect({ endpoints: run.endpoints, onRequest: (entry) => log.push(entry) }), log };
}

/** A proofless pool deposit into `keys`' main key, paid by that key. */
async function poolDeposit(keys: B2Keys, amount: bigint): Promise<string> {
  const main = keys.mainKeypair();
  const depositor = main.toSolanaSigner();
  const shielded = main.shieldedAddress();
  const instruction = await depositInstruction({
    tree: run.conn.client.tree,
    depositor,
    deposits: [{ asset: DepositAsset.sol(), viewTag: shielded.confidentialViewTag(), recipientOwnerHash: shielded.ownerHash(), amount }],
  });
  return (await sendInstructions(run.conn, depositor, [instruction])).signature;
}

async function finalized(signature: string, timeoutMs = 120_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const status = (await run.conn.client.solanaRpc.getSignatureStatuses([signature as Signature]).send()).value[0];
    if (status?.confirmationStatus === "finalized") return;
    if (Date.now() > until) throw new Error(`${signature} was not finalized in time`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** vault-prover per request; once armed, the next `vaultUtxo` check is held until `release()`. */
function latchedTransport(armed: boolean): { transport: (request: Uint8Array) => Promise<Uint8Array>; arm: () => void; held: Promise<void>; release: () => void; checks: () => number } {
  let releaseLatch = () => {};
  const latch = new Promise<void>((resolve) => (releaseLatch = resolve));
  let markHeld = () => {};
  const held = new Promise<void>((resolve) => (markHeld = resolve));
  let checks = 0;
  let holdAt = armed ? 1 : 0;
  const run = (request: Uint8Array) =>
    new Promise<Uint8Array>((resolve, reject) => {
      const child = spawn(DEFAULT_VAULT_ARTIFACTS.proverBin, [DEFAULT_VAULT_ARTIFACTS.zkDir], { stdio: ["pipe", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 || code === 2 ? resolve(new Uint8Array(Buffer.concat(chunks))) : reject(new Error(`vault-prover exited with ${code}`))));
      child.stdin.end(request);
    });
  return {
    async transport(request) {
      if ((decode(request) as { op?: string }).op === "vaultUtxo" && ++checks === holdAt) {
        markHeld();
        await latch;
      }
      return run(request);
    },
    arm: () => {
      holdAt = checks + 1;
    },
    held,
    release: () => releaseLatch(),
    checks: () => checks,
  };
}

/** A fresh seed with three shields into its address: three vault UTXOs. */
async function seedWithUtxos(test: string): Promise<{ mnemonic: string; amounts: bigint[] }> {
  const mnemonic = generateMnemonic();
  const wallet = await B2Wallet.open({ mnemonic, connection: run.conn, sponsor: run.sponsor, store: new MemoryStateStore() });
  const source = await generateKeyPairSigner();
  await capture((await airdrop(run.conn, source.address, LAMPORTS)).signature, test, "fund-source");
  const amounts = [11_000_000n, 12_000_000n, 13_000_000n];
  for (const amount of amounts) await capture((await wallet.shield({ from: source, asset: SOL, amount })).signature, test, `shield-${amount}`);
  wallet.destroy();
  return { mnemonic, amounts };
}

const openLatched = (mnemonic: string, transport: (request: Uint8Array) => Promise<Uint8Array>) =>
  B2Wallet.open({ mnemonic, connection: run.conn, sponsor: run.sponsor, store: new MemoryStateStore(), vault: { ...DEFAULT_VAULT_CONFIG, artifacts: { ...DEFAULT_VAULT_ARTIFACTS, transport } } });

const balancesOf = (entries: readonly { asset: AssetName; amount: bigint }[]) => entries.map((entry) => `${entry.asset}:${entry.amount}`).sort();

/** Runs scripts/check-anon.ts; its output is kept only to check it names no value. */
async function checkAnon(args: readonly string[] = []): Promise<{ code: number; output: string; summary: { ok: boolean; scanned: Record<string, unknown>; values: { total: number; shorterThan5: number }; exceptions: Record<string, { entries: number; used: number; matches: number }>; hits: { file: string; where: string; rule: string }[] } }> {
  const out = join(run.temp, `anon-${Date.now()}.json`);
  const result = spawnSync(process.execPath, [join(ROOT, "scripts", "check-anon.ts"), "--json", out, ...args], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: result.status ?? -1, output: `${result.stdout}${result.stderr}`, summary: JSON.parse(await readFile(out, "utf8")) };
}

describe("b2 milestone 11: last indexer call, safe snapshots, clean records", () => {
  beforeAll(async () => {
    await rm(EVIDENCE_DIR, { recursive: true, force: true });
    await mkdir(EVIDENCE_DIR, { recursive: true });
    run.temp = await mkdtemp(join(tmpdir(), "b2-m11-"));
    run.cleanups.push(() => rm(run.temp, { recursive: true, force: true }));
    run.endpoints = endpointsFromEnv();
    run.conn = await connect({ endpoints: run.endpoints });
    run.tokens = await loadTokens();
    run.sponsor = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(await readFile(SPONSOR_FILE, "utf8")) as number[]));
    await capture((await airdrop(run.conn, run.sponsor.address, 50n * LAMPORTS)).signature, "0", "airdrop-sponsor");
    const report = run.report;
    report.plan("1", "Regression", "Every test of milestones 1 to 10 passes in this run (as there, milestone 7 test 7b, milestone 8 test 9 and milestone 9 tests 4 and 5 may be not run).");
    report.plan("2", "No indexer", "(a) With the indexer process stopped, milestone 10 test 5 again through the app: C's public account funded (2 SOL, 100,000 units of a test token), C shields 0.2 SOL and 60,000 units, sends 0.05 SOL and 20,000 units to D, D unshields 0.01 SOL and 5,000 units; balances and Activity as there; 0 requests to the indexer. (b) b2-core: a vaultDeposit of 30,000,000 lamports from pool notes and a vaultRelease of 10,000,000 work with 0 indexer requests, and the depositor key's indexer sync state (checkpoints, last sync time) is identical after the local scans to what it was before.");
    report.plan("3", "Snapshot at finalized", "Export while newer transactions are confirmed but not finalized: the snapshot holds none of them, only transactions at or below the newest finalized slot, and records its slot. A fresh wallet imports it, syncs forward, and ends with roots equal to the tree account's and the live wallet's balances.");
    report.plan("3b", "Substitute: snapshot cut at an injected finalized slot", "Under its own name, not closing the gate: the same history cut at the slot getSlot reports at finalized, injected; the four newer transactions above it are left out; two exports are byte-identical; a fresh wallet imports it, syncs forward, roots equal the tree account's, balances equal the live wallet's.");
    report.plan("4", "Crash loop", "Kill the pool prover four times within 60 seconds: it is restarted three times; at the fourth exit the app shows PROVER_UNAVAILABLE and does not restart it; a manual retry (the next shield) starts it and the shield is confirmed.");
    report.plan("5", "Anonymity", "`check-anon` passes on tracked files, promoted evidence and the packaged bundle. Four controls through the real script, each then removed: a file with the home path, one with an email address, one with an absolute outside path, and a binary with the home path in a copy of the bundle; each is reported by file and rule, and its value is not printed.");
    report.plan("6", "Git identity", "A commit made with this repository's configuration and TZ=UTC has author and committer `b2 <dev@b2.invalid>` and offset +0000. Counts for the existing history: distinct author identities, and commits with a non-UTC offset.");
    report.plan("7", "Unlock time (evidence)", "In the packaged app, from pressing Unlock to a ready (synced) balance, 5 times: median and range, with the system load recorded.");
    report.plan("8", "Race, amount and landing page checks", "tests/unit/scan-race.test.ts (6 tests) and apps/desktop/tests/amounts.test.ts (9 tests) all pass; pnpm site:build with check-site and pnpm --filter b2-site shots pass.");
    report.plan("8b", "Overlapping scans (b2-core, on chain)", "A wallet with three vault UTXOs; the helper's first check of a scan is held; a second scan made in that window returns all three; after both finish, balances and history count each UTXO once. (b) A scan whose helper fails during a check reports the error; the next scan returns all three.");
    report.plan("8c", "A read during recovery (b2-core, on chain)", "The same wallet, warm; recover() is started and its first check held; a read made in that window returns no fewer vault UTXOs than the wallet held before recover() started.");
  }, 300_000);

  afterAll(async () => {
    for (const instance of [...run.instances]) await close(instance).catch(() => undefined);
    for (const cleanup of run.cleanups.reverse()) await cleanup();
    const rows = run.report.rows.map((row) => ({ ...row, status: row.status === "blocked" ? (/^not run/.test(row.actual) ? "not run" : "fail") : row.status }));
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    run.report.section("Deviations", run.deviations.length === 0 ? "none" : run.deviations.map((entry) => `- ${entry}`).join("\n"));
    const header = [
      "## Milestone 11 · last indexer call, safe snapshots, clean records",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5", "6", "8"])}; substitute ${statusOf(["3b"])}; evidence ${statusOf(["7"])}; on-chain race checks ${statusOf(["8b", "8c"])}.`,
      "",
      `Generated on ${new Date().toISOString()}. Localnet only, test keys only, with the indexer process stopped. Evidence: ${run.evidence.length} transaction files in [\`evidence/m11/\`](evidence/m11/) and the JSON files named in each row. Status is pass, fail or not run.`,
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

  it("1 · regression: milestones 1 to 10 pass in this run", { timeout: 120_000 }, async () => {
    run.test = "1";
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run through vitest's global setup");
      const allowed = new Set(["7:7b", "8:9", "9:4", "9:5"]);
      const results: string[] = [];
      const notRun: string[] = [];
      for (const milestone of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]) {
        const file = join(runEvidenceDir(milestone), "report-section.md");
        const { mtimeMs } = await (await import("node:fs/promises")).stat(file);
        if (mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 11 in this run`);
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
        leakage: "As recorded in milestones 1 to 10.",
      };
    });
  });

  it("2 · no indexer: the full flow through the app, and a vault deposit and release", { timeout: 3_600_000 }, async () => {
    run.test = "2";
    await run.report.run("2", async () => {
      const { stdout } = await execFileAsync("pgrep", ["-f", "photon-darwin-arm64"]).catch(() => ({ stdout: "" }));
      const pids = stdout.trim().split("\n").filter(Boolean);
      for (const pid of pids) process.kill(Number(pid));
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const refused = await fetch(run.endpoints.indexerUrl, { method: "POST", body: "{}" }).then(() => false, () => true);
      expect(refused, "the indexer URL refuses connections").toBe(true);

      // (a) Milestone 10 test 5 through the interface.
      const c = await launch("C", join(run.temp, "profile-c"));
      run.addresses.c = await createWallet(c);
      const d = await launch("D", join(run.temp, "profile-d"));
      run.addresses.d = await createWallet(d);
      const mint = run.tokens.mintA.address as string;
      await go(c, "home");
      await c.page.waitForFunction(() => (document.querySelector('[data-testid="public-address"]')?.textContent ?? "").length > 30, null, { timeout: 120_000 });
      const cPublic = (await tid(c.page, "public-address").textContent()) as Address;
      await capture((await airdrop(run.conn, cPublic, 2n * LAMPORTS)).signature, "2", "fund-C-public-SOL");
      await mintTestTokens(run.tokens.mintA, cPublic, 100_000n);
      const sent: { label: string; signature: string }[] = [];
      const record = async (instance: Instance, name: "shield" | "send" | "unshield", label: string, fill: Record<string, string>) => sent.push({ label, signature: await step(instance, name, label, fill) });
      await record(c, "shield", "C-shield-SOL", { "shield-asset": "SOL", "shield-amount": "0.2" });
      await record(c, "shield", "C-shield-token", { "shield-asset": mint, "shield-amount": "60000" });
      await syncedActivity(c);
      await record(c, "send", "C-send-SOL", { "send-to": run.addresses.d, "send-asset": "SOL", "send-amount": "0.05" });
      await record(c, "send", "C-send-token", { "send-to": run.addresses.d, "send-asset": mint, "send-amount": "20000" });
      await syncedActivity(d);
      const destination = (await generateKeyPairSigner()).address;
      await go(d, "home");
      await record(d, "unshield", "D-unshield-SOL", { "unshield-to": destination, "unshield-asset": "SOL", "unshield-amount": "0.01" });
      await record(d, "unshield", "D-unshield-token", { "unshield-to": destination, "unshield-asset": mint, "unshield-amount": "5000" });
      const activityC = await syncedActivity(c);
      const activityD = await syncedActivity(d);
      await go(c, "home");
      await c.page.waitForTimeout(1000);
      await go(d, "home");
      await d.page.waitForTimeout(1500);
      const shown = { cPrivate: await table(c.page, "private-balance"), dPrivate: await table(d.page, "private-balance") };
      const rows = (entries: { direction: string; asset: string; amount: string }[]) => entries.map((entry) => `${entry.direction} ${entry.asset} ${entry.amount}`).sort();
      for (const entry of sent) await capture(entry.signature, "2", entry.label);
      await harvest(c);
      await harvest(d);
      const appRequests = run.net.filter((entry) => entry.test === "2");
      const kindOf = (url: string) => (url.startsWith(run.endpoints.indexerUrl) ? "indexer" : url.startsWith(run.endpoints.solanaRpcUrl) ? "rpc" : /^http:\/\/127\.0\.0\.1:\d+/.test(url) ? "pool prover (loopback)" : "other");
      const tally = Object.entries(appRequests.reduce<Record<string, number>>((out, entry) => ({ ...out, [kindOf(entry.url)]: (out[kindOf(entry.url)] ?? 0) + 1 }), {}));
      const indexerFromApp = appRequests.filter((entry) => kindOf(entry.url) === "indexer").length;

      // (b) b2-core's vaultDeposit and vaultRelease, the indexer still stopped.
      const { conn, log } = await logged();
      const mnemonic = generateMnemonic();
      const keys = await B2Keys.fromMnemonic(mnemonic);
      await capture((await airdrop(run.conn, keys.solanaAddress(0) as Address, LAMPORTS)).signature, "2", "fund-W-main");
      const funded = await poolDeposit(keys, 50_000_000n);
      await capture(funded, "2", "W-pool-deposit");
      keys.destroy();
      // The depositor key's saved wallet carries indexer checkpoints; the local scans must leave them, and its last sync time, as they were.
      const store = new MemoryStateStore();
      const own = await B2Keys.fromMnemonic(mnemonic);
      const syncState = (serialized: string | undefined) => {
        const parsed = JSON.parse(serialized ?? "{}") as { lastSynced?: unknown; syncCheckpoints?: unknown };
        return { lastSynced: parsed.lastSynced ?? null, syncCheckpoints: parsed.syncCheckpoints ?? null };
      };
      const seeded = JSON.parse(ShieldedAccount.create(0, own.mainKeypair()).serialize()) as { syncCheckpoints: unknown };
      const ownTag = Buffer.from(own.mainKeypair().shieldedAddress().confidentialViewTag()).toString("hex");
      seeded.syncCheckpoints = { transactions: [{ key: ownTag, slot: "1" }], proofless: [{ key: ownTag, slot: "1" }], nullifiers: [] };
      await store.save(0, JSON.stringify(seeded));
      const depositorBefore = syncState(await store.load(0));
      const wallet = await B2Wallet.open({ mnemonic, connection: conn, sponsor: run.sponsor, store });
      const before = log.length;
      const deposit = await wallet.vaultDeposit(await wallet.address(), 30_000_000n);
      await capture(deposit.signature, "2", "W-vault-deposit");
      const changeAfterDeposit = wallet.balance(0);
      const utxo = (await wallet.vaultUtxos()).find((entry) => !entry.spent && entry.amount === 30_000_000n);
      if (!utxo) throw new Error("the deposit's vault UTXO was not found");
      const release = await wallet.vaultRelease(utxo, { amount: 10_000_000n });
      await capture(release.signature, "2", "W-vault-release");
      const payout = wallet.balance(release.payout.index);
      const vaultLeft = await wallet.vaultBalance();
      wallet.destroy();
      const depositorAfter = syncState(await store.load(0));
      const payoutAfter = syncState(await store.load(release.payout.index));
      const payoutFresh = syncState(ShieldedAccount.create(release.payout.index, own.receiveKeypair(release.payout.index)).serialize());
      own.destroy();
      const syncStateKept = { depositor: JSON.stringify(depositorAfter) === JSON.stringify(depositorBefore), payout: JSON.stringify(payoutAfter) === JSON.stringify(payoutFresh) };
      const walletRequests = log.slice(before);
      const indexerFromCore = walletRequests.filter((entry) => entry.url.startsWith(run.endpoints.indexerUrl)).length;
      const methods = Object.entries(walletRequests.reduce<Record<string, number>>((out, entry) => {
        let method = "?";
        try {
          method = (JSON.parse(entry.body) as { method?: string }).method ?? "?";
        } catch {
          method = new URL(entry.url).pathname;
        }
        return { ...out, [method]: (out[method] ?? 0) + 1 };
      }, {}));
      const evidence = { indexerStopped: { killed: pids.length, refused }, app: { shown, activityC, activityD, tally, indexer: indexerFromApp, total: appRequests.length }, core: { deposit: deposit.signature, release: release.signature, changeAfterDeposit, payout, vaultLeft, requests: walletRequests.length, indexer: indexerFromCore, methods, syncStateKept } };
      await writeFile(join(EVIDENCE_DIR, "no-indexer.json"), json(evidence));
      expect(run.evidence.filter((entry) => entry.file.includes("-t2-")).every((entry) => entry.err === null)).toBe(true);
      expect(shown.cPrivate).toEqual({ SOL: "150000000", [mint]: "40000" });
      expect(shown.dPrivate).toEqual({ SOL: "40000000", [mint]: "15000" });
      expect(rows(activityC)).toEqual([`shield SOL 200000000`, `shield ${mint} 60000`, `sent SOL 50000000`, `sent ${mint} 20000`].sort());
      expect(rows(activityD)).toEqual([`received SOL 50000000`, `received ${mint} 20000`, `unshield SOL 10000000`, `unshield ${mint} 5000`].sort());
      expect([...activityC, ...activityD].every((entry) => entry.state === "confirmed")).toBe(true);
      expect(tally.filter(([kind]) => kind === "other")).toEqual([]);
      expect(indexerFromApp, "requests from the app to the indexer").toBe(0);
      expect(changeAfterDeposit, "the depositor's change, found without the indexer").toBe(20_000_000n);
      expect(payout, "the payout, found without the indexer").toBe(10_000_000n);
      expect(vaultLeft).toBe(20_000_000n);
      expect(indexerFromCore, "requests from vaultDeposit and vaultRelease to the indexer").toBe(0);
      expect(depositorAfter, "the depositor key's indexer checkpoints and last sync time after the local scans").toEqual(depositorBefore);
      expect(payoutAfter, "the payout key's indexer sync state: none, as for a key the indexer never read").toEqual(payoutFresh);
      return {
        actual: `Indexer stopped (${pids.length} process${pids.length === 1 ? "" : "es"} killed now; its URL refuses connections). (a) Through two app instances: C's public account funded with 2 SOL and 100,000 units of mint A; C shielded 200,000,000 lamports and 60,000 units and sent 50,000,000 and 20,000 to D; D unshielded 10,000,000 and 5,000 to a fresh address. Private balances shown: C SOL ${shown.cPrivate["SOL"]}, mint A ${shown.cPrivate[mint]}; D SOL ${shown.dPrivate["SOL"]}, mint A ${shown.dPrivate[mint]}. Activity: C ${rows(activityC).join("; ")}; D ${rows(activityD).join("; ")}, all confirmed. The app made ${appRequests.length} requests: ${tally.map(([kind, count]) => `${count} × ${kind}`).join(", ")}; 0 to the indexer. (b) b2-core: a fresh wallet with 50,000,000 lamports of pool notes (one proofless deposit) deposited 30,000,000 to its own address with vaultDeposit (change ${changeAfterDeposit} found after it) and released 10,000,000 to one-time key ${release.payout.index} with vaultRelease (payout ${payout} found after it; ${vaultLeft} left in the vault): ${walletRequests.length} requests (${methods.map(([method, count]) => `${count} × ${method}`).join(", ")}), ${indexerFromCore} to the indexer. The depositor key's saved wallet, seeded with indexer checkpoints, kept its checkpoints and last sync time unchanged through both local scans; the payout key's has no indexer sync state, as for a key the indexer never read.`,
        signatures: run.evidence.filter((entry) => entry.file.includes("-t2-")).map(ref),
        leakage: "As in milestone 10 test 5 for the app's transactions. The deposit shows its depositor key, as every pool deposit does; finding the notes adds no request that names the key.",
      };
    });
  });

  it("3 · snapshot at finalized", { timeout: 1_200_000 }, async () => {
    run.test = "3";
    await run.report.run("3", async () => {
      const mnemonic = generateMnemonic();
      const live = await B2Wallet.open({ mnemonic, connection: run.conn, sponsor: run.sponsor, store: new MemoryStateStore() });
      const source = await generateKeyPairSigner();
      await capture((await airdrop(run.conn, source.address, LAMPORTS)).signature, "3", "fund-source");
      const first = await live.shield({ from: source, asset: SOL, amount: 50_000_000n });
      await capture(first.signature, "3", "shield-finalized");
      await finalized(first.signature);
      // Newer transactions, exported before they can be finalized.
      const payer = await B2Keys.fromMnemonic(generateMnemonic());
      await airdrop(run.conn, payer.solanaAddress(0) as Address, LAMPORTS);
      const newer: string[] = [];
      for (let count = 0; count < 3; count++) newer.push(await poolDeposit(payer, 1000n));
      payer.destroy();
      const second = await live.shield({ from: source, asset: SOL, amount: 20_000_000n });
      newer.push(second.signature);
      // What the local validator answers at each commitment level, read just before the exports.
      const rpc = run.conn.client.solanaRpc;
      const commitments = {
        getSlot: Object.fromEntries(await Promise.all((["processed", "confirmed", "finalized"] as const).map(async (commitment) => [commitment, (await rpc.getSlot({ commitment }).send()).toString()]))) as Record<string, string>,
        treeAccountContextSlot: Object.fromEntries(await Promise.all((["confirmed", "finalized"] as const).map(async (commitment) => [commitment, (await rpc.getAccountInfo(run.conn.client.tree, { encoding: "base64", commitment }).send()).context.slot.toString()]))) as Record<string, string>,
        treeListingNewest: Object.fromEntries(await Promise.all((["confirmed", "finalized"] as const).map(async (commitment) => [commitment, (await rpc.getSignaturesForAddress(run.conn.client.tree, { commitment, limit: 1 }).send())[0]?.slot.toString() ?? null]))) as Record<string, string | null>,
      };
      const injected = BigInt(commitments.getSlot["finalized"]!);
      const file = join(run.temp, "finalized-snapshot.json");
      const exported = await live.exportMirror(file);
      // Substitute (test 3b): the same history cut at the finalized slot getSlot reported, injected; exported twice.
      const subFile = join(run.temp, "injected-snapshot.json");
      const subFile2 = join(run.temp, "injected-snapshot-2.json");
      const substitute = await live.exportMirror(subFile, { injectedFinalizedSlot: injected });
      await live.exportMirror(subFile2, { injectedFinalizedSlot: injected });
      const identical = (await readFile(subFile, "utf8")) === (await readFile(subFile2, "utf8"));
      const statuses = (await rpc.getSignatureStatuses(newer as Signature[]).send()).value.map((status) => ({ slot: status?.slot.toString() ?? null, confirmation: status?.confirmationStatus ?? null }));
      const liveBalances = balancesOf(await live.balances());
      live.destroy();
      for (const signature of newer) await capture(signature, "3", "newer");
      const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
      const examine = async (path: string, F: bigint) => {
        const snapshot = JSON.parse(await readFile(path, "utf8")) as { position: { finalizedSlot: string | null }; listing: { signature: string; slot: string }[] };
        const listed = new Set(snapshot.listing.map((entry) => entry.signature));
        const highest = snapshot.listing.reduce((max, entry) => (BigInt(entry.slot) > max ? BigInt(entry.slot) : max), 0n);
        const { conn, log } = await logged();
        const fresh = await B2Wallet.open({ mnemonic, connection: conn, store: new MemoryStateStore() });
        const imported = await fresh.importMirror(path);
        const freshBalances = balancesOf(await fresh.balances());
        fresh.destroy();
        const above = newer.filter((_, at) => BigInt(statuses[at]!.slot ?? "0") > F);
        return {
          F,
          finalizedSlotInFile: snapshot.position.finalizedSlot,
          highestListedSlot: highest.toString(),
          newer: newer.map((signature, at) => ({ signature, slot: statuses[at]?.slot ?? null, confirmation: statuses[at]?.confirmation ?? null, inSnapshot: listed.has(signature) })),
          above,
          firstInSnapshot: listed.has(first.signature),
          import: { accepted: imported.accepted, rejection: imported.rejection?.message ?? null, status: imported.state.status, fetched: imported.state.fetched, utxo: [hex(imported.state.utxo.mirrorRoot), hex(imported.state.utxo.chainRoot)], nullifier: [hex(imported.state.nullifier.mirrorRoot), hex(imported.state.nullifier.chainRoot)], requests: log.length },
          freshBalances,
          listed,
        };
      };
      const asWritten = await examine(file, BigInt(exported.newestFinalizedSlot));
      const injectedCut = await examine(subFile, injected);
      const tells = {
        getSlot: BigInt(commitments.getSlot["finalized"]!) < BigInt(commitments.getSlot["confirmed"]!),
        treeAccount: BigInt(commitments.treeAccountContextSlot["finalized"]!) < BigInt(commitments.treeAccountContextSlot["confirmed"]!),
        treeListing: commitments.treeListingNewest["finalized"] !== commitments.treeListingNewest["confirmed"],
      };
      const strip = ({ listed: _listed, ...rest }: Awaited<ReturnType<typeof examine>>) => rest;
      run.t3b = { injected: strip(injectedCut), substitute, identical, liveBalances };
      await writeFile(join(EVIDENCE_DIR, "snapshot-finalized.json"), json({ commitments, tells, exported, asWritten: strip(asWritten), substitute: { exported: substitute, ...strip(injectedCut), twoExportsIdentical: identical }, liveBalances }));
      const seen = `What the local validator answered just before the exports: getSlot processed ${commitments.getSlot["processed"]}, confirmed ${commitments.getSlot["confirmed"]}, finalized ${commitments.getSlot["finalized"]}; the tree account's context slot ${commitments.treeAccountContextSlot["confirmed"]} at confirmed and ${commitments.treeAccountContextSlot["finalized"]} at finalized; the newest listed tree transaction at slot ${commitments.treeListingNewest["confirmed"]} at confirmed and ${commitments.treeListingNewest["finalized"]} at finalized.`;
      const written = `The export (tree account and listing read at finalized) gave F = ${exported.newestFinalizedSlot} and holds ${asWritten.above.length === 0 ? "every one" : "none"} of the four newer transactions (slots ${statuses.map((status) => status.slot).join(", ")}; ${asWritten.newer.filter((entry) => entry.inSnapshot).length} of 4 in the snapshot).`;
      if (!tells.treeAccount || !tells.treeListing) {
        return {
          status: "fail",
          actual: `Fail as written: the local validator does not tell confirmed from finalized for ${[!tells.treeAccount ? "the tree account read" : "", !tells.treeListing ? "the tree listing" : ""].filter(Boolean).join(" or ")}. ${seen} ${written} So the snapshot cannot leave out confirmed but not finalized transactions here; gate "Snapshots at finalized" stays open. Import of that snapshot: ${asWritten.import.accepted ? "accepted" : "rejected"}, roots ${asWritten.import.utxo[0] === asWritten.import.utxo[1] && asWritten.import.nullifier[0] === asWritten.import.nullifier[1] ? "equal" : "not equal"} to the tree account's, balances ${asWritten.freshBalances.join(", ")}. Substitute check: test 3b.`,
          signatures: run.evidence.filter((entry) => entry.file.includes("-t3-")).map(ref),
          leakage: "A snapshot holds public chain data only (milestone 8 test 7).",
        };
      }
      expect(statuses.every((status) => status.confirmation === "confirmed" || status.confirmation === "finalized")).toBe(true);
      expect(asWritten.above, "a newer transaction was above F at export").toContain(second.signature);
      for (const entry of asWritten.newer) expect(entry.inSnapshot, `${entry.signature}: in the snapshot exactly when at or below F`).toBe(BigInt(entry.slot ?? "0") <= asWritten.F);
      expect(asWritten.firstInSnapshot).toBe(true);
      expect(asWritten.finalizedSlotInFile).toBe(asWritten.highestListedSlot);
      expect(asWritten.import.accepted, asWritten.import.rejection ?? "").toBe(true);
      expect(asWritten.import.status).toBe("match");
      expect(asWritten.import.utxo[0]).toBe(asWritten.import.utxo[1]);
      expect(asWritten.import.nullifier[0]).toBe(asWritten.import.nullifier[1]);
      expect(asWritten.freshBalances).toEqual(liveBalances);
      return {
        actual: `${seen} ${written} A fresh wallet imported it: accepted, ${asWritten.import.fetched} transactions fetched to reach the tip, both roots equal the tree account's; balances ${asWritten.freshBalances.join(", ")}, the live wallet's.`,
        signatures: run.evidence.filter((entry) => entry.file.includes("-t3-")).map(ref),
        leakage: "A snapshot holds public chain data only (milestone 8 test 7).",
      };
    });
  });

  it("3b · substitute: snapshot cut at an injected finalized slot", { timeout: 600_000 }, async () => {
    run.test = "3b";
    await run.report.run("3b", async () => {
      const t = run.t3b;
      if (!t) throw new Error("test 3 did not run");
      const cut = t.injected;
      expect(cut.above.length, "newer transactions above the injected slot").toBeGreaterThan(0);
      for (const entry of cut.newer) expect(entry.inSnapshot, `${entry.signature}: in the snapshot exactly when at or below the injected slot`).toBe(BigInt(entry.slot ?? "0") <= cut.F);
      expect(cut.firstInSnapshot).toBe(true);
      expect(BigInt(cut.highestListedSlot) <= cut.F).toBe(true);
      expect(cut.finalizedSlotInFile).toBe(cut.highestListedSlot);
      expect(t.identical, "two exports of the same history are byte-identical").toBe(true);
      expect(cut.import.accepted, cut.import.rejection ?? "").toBe(true);
      expect(cut.import.status).toBe("match");
      expect(cut.import.fetched).toBeGreaterThanOrEqual(cut.above.length);
      expect(cut.import.utxo[0]).toBe(cut.import.utxo[1]);
      expect(cut.import.nullifier[0]).toBe(cut.import.nullifier[1]);
      expect(cut.freshBalances).toEqual(t.liveBalances);
      expect(t.liveBalances).toEqual([`${SOL}:70000000`]);
      return {
        actual: `Cut at the slot getSlot reported at finalized (${cut.F}), injected: the snapshot (${t.substitute.transactions} transactions) holds ${cut.newer.filter((entry) => entry.inSnapshot).length} of the 4 newer transactions (${cut.above.length} were above that slot) and every listed slot is at or below it; finalizedSlot in the file ${cut.finalizedSlotInFile} (its newest transaction); two exports were byte-identical. Its trees are a prefix of the mirror checked at the tip (it cannot be checked against the tree account at that slot here). A fresh wallet imported it: accepted, ${cut.import.fetched} transactions fetched forward, both roots equal the tree account's; balances ${cut.freshBalances.join(", ")}, the live wallet's. This does not close the gate.`,
        signatures: [],
        leakage: "A snapshot holds public chain data only (milestone 8 test 7).",
      };
    });
  });

  it("4 · crash loop: four prover exits within 60 seconds", { timeout: 1_200_000 }, async () => {
    run.test = "4";
    await run.report.run("4", async () => {
      const c = run.instances.find((instance) => instance.name === "C")!;
      const waitPid = async (previous: number | undefined) => {
        for (let tries = 0; tries < 600; tries++) {
          const pid = await proverPid(c);
          if (pid !== undefined && pid !== previous) return pid;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error("the pool prover was not started again");
      };
      const kills: { pid: number; at: number }[] = [];
      let pid = await waitPid(undefined);
      const restarts: number[] = [];
      for (let kill = 1; kill <= 4; kill++) {
        process.kill(pid, "SIGKILL");
        kills.push({ pid, at: Date.now() });
        if (kill < 4) {
          pid = await waitPid(pid);
          restarts.push(pid);
        }
      }
      const window = kills.at(-1)!.at - kills[0]!.at;
      await c.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="prover-status"]')?.dataset["state"] === "unavailable", null, { timeout: 60_000 });
      const banner = { code: await tid(c.page, "prover-status").getAttribute("data-code"), message: await tid(c.page, "prover-status").textContent(), visible: await tid(c.page, "prover-status").isVisible() };
      await c.page.waitForTimeout(5000);
      const afterWait = { pid: await proverPid(c), state: await proverState(c) };
      const retry = await step(c, "shield", "C-shield-after-retry", { "shield-asset": "SOL", "shield-amount": "0.001" }).then(
        (signature) => ({ signature, error: "" }),
        (error: unknown) => ({ signature: "", error: String(error) }),
      );
      if (retry.signature) await capture(retry.signature, "4", "C-shield-after-retry");
      const afterRetry = { pid: await proverPid(c), state: await proverState(c), banner: await tid(c.page, "prover-status").getAttribute("data-state"), hidden: await tid(c.page, "prover-status").isHidden() };
      await harvest(c);
      await writeFile(join(EVIDENCE_DIR, "crash-loop.json"), json({ kills: kills.map((entry) => ({ at: entry.at - kills[0]!.at })), restarts: restarts.length, windowMs: window, banner, afterWait, retry, afterRetry }));
      expect(window, "four kills within 60 seconds").toBeLessThan(60_000);
      expect(restarts.length).toBe(3);
      expect(banner.code).toBe("PROVER_UNAVAILABLE");
      expect(banner.visible).toBe(true);
      expect(afterWait.pid, "not restarted after the fourth exit").toBeUndefined();
      expect(afterWait.state.state).toBe("unavailable");
      expect(retry.error).toBe("");
      expect(afterRetry.pid).toBeDefined();
      expect(afterRetry.state.state).toBe("up");
      expect(afterRetry.hidden).toBe(true);
      return {
        actual: `The pool prover was killed four times in ${s(window)}: it was started again after each of the first three (three new processes); after the fourth exit the app showed PROVER_UNAVAILABLE ("${banner.message}") and 5 s later there was still no prover process (state ${afterWait.state.state}, ${afterWait.state.restartsInWindow} restarts in the window). The next shield (1,000,000 lamports) was the manual retry: it started the prover and was confirmed; the message was gone.`,
        signatures: run.evidence.filter((entry) => entry.file.includes("-t4-")).map(ref),
        leakage: "As any shield.",
      };
    });
  });

  it("5 · anonymity: tracked files, promoted evidence, the packaged bundle, and four controls", { timeout: 1_800_000 }, async () => {
    run.test = "5";
    await run.report.run("5", async () => {
      const clean = await checkAnon();
      const home = process.env["HOME"] ?? "";
      const controls: { name: string; file: string; rule: string; code: number; reported: boolean; valuePrinted: boolean }[] = [];
      const plant = async (name: string, file: string, body: string | Buffer, rule: string, value: string, args: readonly string[] = [], reportedAs = file) => {
        await writeFile(file.startsWith("/") ? file : join(ROOT, file), body);
        try {
          const result = await checkAnon(args);
          controls.push({ name, file: reportedAs, rule, code: result.code, reported: result.summary.hits.some((hit) => hit.file === reportedAs && hit.rule === rule), valuePrinted: result.output.includes(value) || JSON.stringify(result.summary).includes(value) });
        } finally {
          await rm(file.startsWith("/") ? file : join(ROOT, file), { force: true });
        }
      };
      const tag = Date.now().toString(36);
      const email = `control-${tag}@example.org`;
      // Built at run time: this file is itself scanned.
      const outside = ["", "opt", `b2-control-${tag}`, "settings.json"].join("/");
      await plant("a file with the home path", `anon-control-home-${tag}.txt`, `cache under ${home}/.cache\n`, "identity", home);
      await plant("a file with an email address", `anon-control-email-${tag}.txt`, `contact ${email}\n`, "email", email);
      await plant("a file with an absolute outside path", `anon-control-path-${tag}.txt`, `read ${outside}\n`, "outside-path", outside);
      const copy = join(run.temp, "bundle-copy", "B2.app");
      await mkdir(join(run.temp, "bundle-copy"), { recursive: true });
      await execFileAsync("cp", ["-cR", BUNDLE, copy]).catch(() => cp(BUNDLE, copy, { recursive: true, verbatimSymlinks: true }));
      const binary = Buffer.concat([Buffer.from([0, 1, 2, 3, 0, 0xff]), Buffer.from(`${home}/Library/b2`, "utf8"), Buffer.from([0, 0xfe, 0])]);
      await plant("a binary with the home path, in a copy of the bundle", join(copy, "Contents", "Resources", `control-${tag}.bin`), binary, "identity", home, ["--bundle", copy], `B2.app/Contents/Resources/control-${tag}.bin`);
      await rm(join(run.temp, "bundle-copy"), { recursive: true, force: true });
      const after = await checkAnon();
      const plist = spawnSync("plutil", ["-convert", "json", "-o", "-", join(BUNDLE, "Contents", "Info.plist")], { encoding: "utf8" }).stdout;
      const info = JSON.parse(plist || "{}") as Record<string, unknown>;
      const personFields = Object.keys(info).filter((key) => /copyright|author|company|vendor|creator/i.test(key));
      const maps = spawnSync("find", [BUNDLE, "-name", "*.map"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length;
      const printed = [clean.output, after.output].some((text) => text.includes(home));
      await writeFile(join(EVIDENCE_DIR, "anonymity.json"), json({ clean: { code: clean.code, scanned: clean.summary.scanned, values: clean.summary.values, exceptions: clean.summary.exceptions, hits: clean.summary.hits }, controls, afterControls: { code: after.code, hits: after.summary.hits.length }, infoPlist: { personFields, keys: Object.keys(info).length }, sourceMaps: maps }));
      expect(clean.code, clean.summary.hits.map((hit) => `${hit.file}: ${hit.where}: ${hit.rule}`).join("; ")).toBe(0);
      expect(printed).toBe(false);
      for (const control of controls) {
        expect(control.code, control.name).toBe(1);
        expect(control.reported, `${control.name} is reported`).toBe(true);
        expect(control.valuePrinted, `${control.name}: the value is not printed`).toBe(false);
      }
      expect(after.code, "clean again after the controls are removed").toBe(0);
      expect(personFields).toEqual([]);
      expect(maps).toBe(0);
      const ex = clean.summary.exceptions;
      return {
        actual: `check-anon passed: ${clean.summary.scanned["tracked"]} repository files, ${clean.summary.scanned["evidence"]} other promoted evidence files, ${clean.summary.scanned["bundle"]} files of the packaged bundle and ${clean.summary.scanned["archived"]} files inside app.asar; ${clean.summary.values.total} values looked for (${clean.summary.values.shorterThan5} shorter than 5 characters). Exceptions used per rule: OS paths in text ${ex["osPaths"]!.used} of ${ex["osPaths"]!.entries} patterns (${ex["osPaths"]!.matches} matches); emails in our own text ${ex["emails"]!.used} of ${ex["emails"]!.entries} (${ex["emails"]!.matches}); files exempt from the email rule ${ex["emailExemptFiles"]!.used} of ${ex["emailExemptFiles"]!.entries}; data files with the identity rule only ${ex["dataFiles"]!.used} of ${ex["dataFiles"]!.entries} patterns (${ex["dataFiles"]!.matches} files); upstream files exempt from the user-root path rule ${ex["userRootPathFiles"]!.used} of ${ex["userRootPathFiles"]!.entries}. Controls: ${controls.map((control) => `${control.name}: exit ${control.code}, reported as ${control.rule}, value ${control.valuePrinted ? "printed" : "not printed"}`).join("; ")}; after removing them, clean again. Info.plist has no author, company or copyright field; the bundle has ${maps} source maps.`,
        signatures: [],
        leakage: "None: the check prints files, lines and rules only.",
      };
    });
  });

  it("6 · git identity of the milestone's commit", { timeout: 120_000 }, async () => {
    run.test = "6";
    await run.report.run("6", async () => {
      const git = (args: readonly string[], env: Record<string, string> = {}) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } }).stdout.trim();
      const config = { name: git(["config", "--local", "user.name"]), email: git(["config", "--local", "user.email"]) };
      const probe = git(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "identity probe"], { TZ: "UTC" });
      const object = git(["cat-file", "-p", probe]);
      const person = (role: string) => {
        const match = new RegExp(`^${role} (.+) <(.+)> (\\d+) ([+-]\\d{4})$`, "m").exec(object);
        return match ? { name: match[1], email: match[2], offset: match[4] } : null;
      };
      const author = person("author");
      const committer = person("committer");
      const lines = git(["log", "--format=%an%x00%ae%x00%ad%x00%cd", "--date=raw", "HEAD"]).split("\n").filter(Boolean);
      const identities = new Set(lines.map((line) => line.split("\0").slice(0, 2).join("\0")));
      const offsets = lines.map((line) => line.split("\0").slice(2).map((date) => date.split(" ")[1]));
      const counts = { commits: lines.length, distinctAuthorIdentities: identities.size, nonUtcAuthor: offsets.filter(([authored]) => authored !== "+0000").length, nonUtcCommitter: offsets.filter(([, committed]) => committed !== "+0000").length, nonUtcEither: offsets.filter(([authored, committed]) => authored !== "+0000" || committed !== "+0000").length };
      await writeFile(join(EVIDENCE_DIR, "git-identity.json"), json({ config, probe: { author, committer }, history: counts }));
      expect(config).toEqual({ name: "b2", email: "dev@b2.invalid" });
      expect(author).toEqual({ name: "b2", email: "dev@b2.invalid", offset: "+0000" });
      expect(committer).toEqual({ name: "b2", email: "dev@b2.invalid", offset: "+0000" });
      return {
        actual: `This repository's git configuration names b2 <dev@b2.invalid>; a probe commit made with it and TZ=UTC has author ${author?.name} <${author?.email}> ${author?.offset} and committer ${committer?.name} <${committer?.email}> ${committer?.offset}. Existing history (${counts.commits} commits, not rewritten): ${counts.distinctAuthorIdentities} distinct author identit${counts.distinctAuthorIdentities === 1 ? "y" : "ies"}; ${counts.nonUtcEither} commits with a non-UTC offset (${counts.nonUtcAuthor} in the author date, ${counts.nonUtcCommitter} in the committer date).`,
        signatures: [],
        leakage: "The counts only.",
      };
    });
  });

  it("7 · unlock time in the packaged app, 5 times (evidence)", { timeout: 1_800_000 }, async () => {
    run.test = "7";
    await run.report.run("7", async () => {
      const executable = join(BUNDLE, "Contents", "MacOS", "B2");
      const profile = join(run.temp, "profile-unlock");
      const replay = (await execFileAsync("pgrep", ["-f", "mainnet-mirror"]).catch(() => ({ stdout: "" }))).stdout.trim().split("\n").filter(Boolean).length;
      const loadBefore = loadavg();
      const first = await launch("U", profile, { executablePath: executable, args: [] });
      await createWallet(first);
      await first.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced", null, { timeout: 300_000 });
      await close(first);
      const samples: number[] = [];
      for (let attempt = 0; attempt < 5; attempt++) {
        const instance = await launch("U", profile, { executablePath: executable, args: [] });
        await tid(instance.page, "screen-unlock").waitFor({ state: "visible", timeout: 120_000 });
        await tid(instance.page, "unlock-password").fill(PASSWORD);
        const started = performance.now();
        await tid(instance.page, "unlock-submit").click();
        await instance.page.waitForFunction(() => document.querySelector('[data-testid="private-balance-SOL"]') !== null && document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced", null, { timeout: 300_000 });
        samples.push(performance.now() - started);
        await close(instance);
      }
      const loadAfter = loadavg();
      const sorted = [...samples].sort((a, b) => a - b);
      const median = sorted[2]!;
      await writeFile(join(EVIDENCE_DIR, "unlock-time.json"), json({ samplesMs: samples, medianMs: median, minMs: sorted[0], maxMs: sorted[4], loadBefore, loadAfter, replayProcesses: replay, bundle: relative(ROOT, BUNDLE) }));
      expect(samples.length).toBe(5);
      return {
        actual: `Unlock to a ready balance in the packaged app, 5 runs on one profile (a new wallet, created and synced once before): ${samples.map((ms) => s(ms)).join(", ")}; median ${s(median)}, range ${s(sorted[0]!)} to ${s(sorted[4]!)}. Load average (1, 5, 15 min) ${loadBefore.map((value) => value.toFixed(2)).join(", ")} before and ${loadAfter.map((value) => value.toFixed(2)).join(", ")} after; the repository's mainnet replay was ${replay === 0 ? "not running" : "running"}; the rest of the load came from programs outside this repository.`,
        signatures: [],
        leakage: "n/a",
      };
    });
  });
  it("8 · the race tests, the amount tests and the landing page checks", { timeout: 1_200_000 }, async () => {
    run.test = "8";
    await run.report.run("8", async () => {
      // Outside this run's global setup, which would empty this run's evidence.
      const config = join(run.temp, "checks.vitest.config.mjs");
      const files = [join(ROOT, "tests", "unit", "scan-race.test.ts"), join(ROOT, "apps", "desktop", "tests", "amounts.test.ts")];
      await writeFile(config, `export default { test: { root: ${JSON.stringify(ROOT)}, include: ${JSON.stringify(files)}, globalSetup: [], setupFiles: [] } };\n`);
      const report = join(run.temp, "checks.json");
      const vitest = spawnSync("pnpm", ["exec", "vitest", "run", "--config", config, "--reporter=json", `--outputFile=${report}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      const results = JSON.parse(await readFile(report, "utf8").catch(() => "{}")) as { numTotalTests?: number; numPassedTests?: number; numFailedTests?: number; testResults?: { name: string; assertionResults: { status: string }[] }[] };
      const perFile = (results.testResults ?? []).map((file) => ({ file: relative(ROOT, file.name), passed: file.assertionResults.filter((entry) => entry.status === "passed").length, total: file.assertionResults.length }));
      const site = spawnSync("pnpm", ["site:build"], { cwd: ROOT, encoding: "utf8" });
      const shots = spawnSync("pnpm", ["--filter", "b2-site", "shots"], { cwd: ROOT, encoding: "utf8" });
      const siteChecks = (shots.stdout.match(/^(pass|FAIL)  .*/gm) ?? []).map((line) => line.replace(/http:\/\/127\.0\.0\.1:\d+/, "the local server"));
      const checkSite = /check-site: \d+ files in dist\/, no problems/.exec(site.stdout)?.[0] ?? "check-site did not pass";
      await writeFile(join(EVIDENCE_DIR, "checks.json"), json({ vitest: { exit: vitest.status, total: results.numTotalTests, passed: results.numPassedTests, failed: results.numFailedTests, perFile }, siteBuild: { exit: site.status, checkSite }, siteShots: { exit: shots.status, checks: siteChecks } }));
      expect(vitest.status, "race and amount tests").toBe(0);
      expect(perFile.map((entry) => entry.file).sort()).toEqual(["apps/desktop/tests/amounts.test.ts", "tests/unit/scan-race.test.ts"]);
      expect(perFile.every((entry) => entry.total > 0 && entry.passed === entry.total)).toBe(true);
      expect(site.status, "pnpm site:build with check-site").toBe(0);
      expect(shots.status, "pnpm --filter b2-site shots").toBe(0);
      return {
        actual: `${perFile.map((entry) => `${entry.file}: ${entry.passed} of ${entry.total} passed`).join("; ")}. pnpm site:build: ${checkSite}. pnpm --filter b2-site shots: ${siteChecks.length} checks, ${siteChecks.filter((line) => line.startsWith("pass")).length} passed (${siteChecks.map((line) => line.replace(/^pass  /, "")).join("; ")}). The race tests' record before the fix (3 of 6 failed, then 6 of 6 passed with it, b2-core unit run) is relayed from the session that made b709fb7, log not kept. Tests 8b and 8c force the same race on chain.`,
        signatures: [],
        leakage: "n/a",
      };
    });
  });

  it("8b · overlapping scans share the cache without losing outputs (on chain)", { timeout: 1_200_000 }, async () => {
    run.test = "8b";
    await run.report.run("8b", async () => {
      const { mnemonic, amounts } = await seedWithUtxos("8b");
      const latch = latchedTransport(true);
      const wallet = await openLatched(mnemonic, latch.transport);
      const first = wallet.vaultUtxos();
      await latch.held;
      const second = await wallet.vaultUtxos();
      latch.release();
      const firstDone = await first;
      const balances = await wallet.balances();
      const history = (await wallet.history()).filter((entry) => entry.direction === "shield");
      wallet.destroy();
      // (b) A check whose helper fails is not a miss: the scan fails, and the next one finds every output.
      const healthy = latchedTransport(false);
      let fail = true;
      const failing = await openLatched(mnemonic, async (request) => {
        if (fail && (decode(request) as { op?: string }).op === "vaultUtxo") {
          fail = false;
          throw new Error("the helper stopped");
        }
        return healthy.transport(request);
      });
      const failed = await failing.vaultUtxos().then(
        (list) => ({ rejected: false, code: "", count: list.length }),
        (error: unknown) => ({ rejected: true, code: (error as { code?: string }).code ?? String(error), count: 0 }),
      );
      const afterFailure = (await failing.vaultUtxos()).length;
      failing.destroy();
      const sum = (list: readonly { amount: bigint; spent?: boolean }[]) => list.reduce((total, entry) => total + entry.amount, 0n);
      const evidence = { owned: amounts.length, second: second.length, first: firstDone.length, checks: latch.checks(), balances: balances.map((entry) => `${entry.asset}:${entry.amount}`), shieldRows: history.length, shieldTotal: sum(history), failedCheck: failed, afterFailure };
      await writeFile(join(EVIDENCE_DIR, "scan-overlap.json"), json(evidence));
      expect(second.length, "the scan made while the first check was held").toBe(amounts.length);
      expect(firstDone.length).toBe(amounts.length);
      expect(balances.map((entry) => `${entry.asset}:${entry.amount}`)).toEqual([`${SOL}:${sum(amounts.map((amount) => ({ amount })))}`]);
      expect(history.length, "each shield counted once").toBe(amounts.length);
      expect(failed.rejected, "a scan whose check failed reports the error").toBe(true);
      expect(afterFailure, "the next scan finds every output").toBe(amounts.length);
      return {
        actual: `Three shields (${amounts.join(", ")} lamports) gave three vault UTXOs. With the first scan's first check held, a second scan returned ${second.length}; the first, released, returned ${firstDone.length}. Afterwards balances ${evidence.balances.join(", ")} and ${history.length} shield rows totalling ${evidence.shieldTotal}: each counted once (${latch.checks()} checks made). (b) A helper failing during a check: that scan failed with ${failed.code} instead of returning a shorter list; the next scan found ${afterFailure}.`,
        signatures: run.evidence.filter((entry) => entry.file.includes("-t8b-")).map(ref),
        leakage: "As any shield.",
      };
    });
  });

  it("8c · a read during recovery keeps what the wallet held (on chain)", { timeout: 1_200_000 }, async () => {
    run.test = "8c";
    await run.report.run("8c", async () => {
      const { mnemonic, amounts } = await seedWithUtxos("8c");
      const held = latchedTransport(false);
      const second = await openLatched(mnemonic, held.transport);
      const warm = (await second.vaultUtxos()).length;
      held.arm();
      const recovering = second.recover();
      await held.held;
      const during = await second.vaultUtxos();
      held.release();
      const recovered = await recovering;
      second.destroy();
      const evidence = { owned: amounts.length, warm, during: during.length, recovered: recovered.vault.length };
      await writeFile(join(EVIDENCE_DIR, "read-during-recover.json"), json(evidence));
      expect(warm).toBe(amounts.length);
      expect(during.length, "the read made while recover() was held").toBeGreaterThanOrEqual(warm);
      expect(recovered.vault.length).toBe(amounts.length);
      return {
        actual: `A warm wallet held ${warm} vault UTXOs. recover() was started and its first check held; a read in that window returned ${during.length}; recover() then returned ${recovered.vault.length}.`,
        signatures: run.evidence.filter((entry) => entry.file.includes("-t8c-")).map(ref),
        leakage: "As any shield.",
      };
    });
  });
});
