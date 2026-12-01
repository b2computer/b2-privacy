// Opens two funded test wallets in the desktop app, for trying it by hand on localnet.
//
//   pnpm demo            start the localnet if needed, prepare and fund wallets A and B,
//                        open "Wallet A" and "Wallet B" at the unlock screen
//   pnpm demo --shots    the same, then unlock both, shield once in A, save one
//                        screenshot per screen to .cache/demo/shots/ and close
//
// Safe to run twice: wallets are kept in .cache/demo/ and only made again when the
// localnet ledger is new; funding tops up only what is missing. Localnet only,
// test keys only (tests/fixtures/m9-keys.json). It never prints phrases or keys.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "playwright";
import { address as toAddress, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, type Address } from "@solana/kit";
import { pbkdf2 } from "@noble/hashes/pbkdf2.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { B2Wallet, MemoryStateStore, connect, endpointsFromEnv, slip10Ed25519, type B2Connection } from "b2-core";
import { loadTokens, mintTestTokens } from "../../../scripts/localnet-tokens.js";
import { airdrop } from "../../../tests/helpers/chain.js";
import { keystoreAddress, writeKeystore } from "../src/main/keystore.js";
import { formatUnits } from "../src/renderer/amounts.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const DEMO = join(ROOT, ".cache", "demo");
const SHOTS = join(DEMO, "shots");
const ASSETS_FILE = join(DEMO, "assets.json");
const ELECTRON = join(APP, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
const MAIN = join(APP, "dist", "main", "main.js");
const SPONSOR_FILE = join(APP, "tests", "fixtures", "m10-sponsor.json");
const PASSWORD = "demo-localnet";
const LAMPORTS = 1_000_000_000n;
const HARDENED = 0x8000_0000;
const WALLETS = [
  { name: "A", fixture: "alice" },
  { name: "B", fixture: "bob" },
] as const;
const shots = process.argv.includes("--shots");
const say = (text: string) => process.stdout.write(`${text}\n`);

/** The public account's address: BIP39 seed, then SLIP-0010 at m/44'/501'/0'/1' (as the app derives it). */
async function publicAccountOf(phrase: string): Promise<Address> {
  const seed = pbkdf2(sha512, new TextEncoder().encode(phrase.normalize("NFKD")), new TextEncoder().encode("mnemonic"), { c: 2048, dkLen: 64 });
  const secret = slip10Ed25519(seed, [44 + HARDENED, 501 + HARDENED, HARDENED, 1 + HARDENED]);
  seed.fill(0);
  try {
    return (await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(secret))).address;
  } finally {
    secret.fill(0);
  }
}

async function localnet(): Promise<void> {
  const endpoints = endpointsFromEnv();
  const healthy = async () => {
    const ok = await fetch(endpoints.solanaRpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }) })
      .then((response) => response.json() as Promise<{ result?: string }>)
      .then((body) => body.result === "ok", () => false);
    const prover = await fetch(`${endpoints.proverUrl}/health`).then((response) => response.ok, () => false);
    const indexer = await fetch(endpoints.indexerUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getIndexerHealth" }) })
      .then((response) => response.json() as Promise<{ result?: unknown }>)
      .then((body) => body.result !== undefined, () => false);
    return ok && prover && indexer;
  };
  if (await healthy()) {
    say("localnet: already running");
    return;
  }
  say("localnet: starting (scripts/localnet.sh start)");
  const started = spawnSync("bash", [join(ROOT, "scripts", "localnet.sh"), "start"], { stdio: ["ignore", "inherit", "inherit"] });
  if (started.status !== 0) throw new Error("the localnet did not start");
}

async function balance(conn: B2Connection, owner: Address): Promise<bigint> {
  return BigInt((await conn.client.solanaRpc.getBalance(owner).send()).value);
}

async function tokenBalance(conn: B2Connection, owner: Address, mint: Address): Promise<bigint> {
  const accounts = await conn.client.solanaRpc.getTokenAccountsByOwner(owner, { mint }, { encoding: "jsonParsed" }).send();
  return accounts.value.reduce((sum, entry) => sum + BigInt((entry.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount), 0n);
}

/** Wallet files from the fixture phrases, made again when the ledger is new. */
async function prepare(conn: B2Connection): Promise<{ name: string; profile: string; publicAccount: Address }[]> {
  await mkdir(DEMO, { recursive: true });
  const genesis = await conn.client.solanaRpc.getGenesisHash().send();
  const marker = join(DEMO, "ledger.txt");
  const known = await readFile(marker, "utf8").catch(() => "");
  const ledgerKey = `${genesis} ${(await loadTokens()).mintA.address}`;
  if (known.trim() !== ledgerKey) {
    for (const wallet of WALLETS) await rm(join(DEMO, `wallet-${wallet.name.toLowerCase()}`), { recursive: true, force: true });
    await writeFile(marker, `${ledgerKey}\n`);
  }
  const phrases = (JSON.parse(await readFile(join(ROOT, "tests", "fixtures", "m9-keys.json"), "utf8")) as { mnemonics: Record<string, string> }).mnemonics;
  const out: { name: string; profile: string; publicAccount: Address }[] = [];
  for (const wallet of WALLETS) {
    const profile = join(DEMO, `wallet-${wallet.name.toLowerCase()}`);
    const phrase = phrases[wallet.fixture]!;
    if (!(await keystoreAddress(profile))) {
      await mkdir(profile, { recursive: true });
      const opened = await B2Wallet.open({ mnemonic: phrase, connection: conn, store: new MemoryStateStore() });
      const address = await opened.address();
      opened.destroy();
      const stateKey = new Uint8Array(randomBytes(32));
      await writeKeystore(profile, PASSWORD, { mnemonic: phrase, stateKey }, address);
      stateKey.fill(0);
      say(`wallet ${wallet.name}: prepared in .cache/demo/wallet-${wallet.name.toLowerCase()}/`);
    } else say(`wallet ${wallet.name}: kept`);
    out.push({ name: wallet.name, profile, publicAccount: await publicAccountOf(phrase) });
  }
  return out;
}

/** Tops up test SOL and the test token on each public account, and SOL on the fee sponsor. */
async function fund(conn: B2Connection, wallets: readonly { name: string; publicAccount: Address }[]): Promise<Address> {
  const tokens = await loadTokens();
  const mint = toAddress(tokens.mintA.address);
  const assets = [{ asset: "SOL", symbol: "SOL", decimals: 9 }, { asset: mint, symbol: "TEST", decimals: tokens.mintA.decimals }];
  await writeFile(ASSETS_FILE, `${JSON.stringify({ note: "Localnet demo asset list, read by the app at start.", assets }, null, 2)}\n`);
  const sponsor = (await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(await readFile(SPONSOR_FILE, "utf8")) as number[]))).address;
  if ((await balance(conn, sponsor)) < 10n * LAMPORTS) await airdrop(conn, sponsor, 100n * LAMPORTS);
  for (const wallet of wallets) {
    if ((await balance(conn, wallet.publicAccount)) < 2n * LAMPORTS) await airdrop(conn, wallet.publicAccount, 5n * LAMPORTS);
    if ((await tokenBalance(conn, wallet.publicAccount, mint)) === 0n) await mintTestTokens(tokens.mintA, wallet.publicAccount, 100n * 10n ** BigInt(tokens.mintA.decimals));
    say(`wallet ${wallet.name}: public account ${wallet.publicAccount.slice(0, 7)}…${wallet.publicAccount.slice(-4)} holds ${formatUnits((await balance(conn, wallet.publicAccount)).toString(), 9)} SOL and ${formatUnits((await tokenBalance(conn, wallet.publicAccount, mint)).toString(), tokens.mintA.decimals)} TEST`);
  }
  return mint;
}

async function open(name: string, profile: string, slot: number): Promise<{ app: ElectronApplication; page: Page }> {
  const endpoints = endpointsFromEnv();
  const env: Record<string, string> = { ...(process.env as Record<string, string>), B2_USER_DATA: profile, B2_SPONSOR_FILE: SPONSOR_FILE, B2_INDEXER_URL: endpoints.indexerUrl, B2_RPC_URL: endpoints.solanaRpcUrl, B2_ASSETS_FILE: ASSETS_FILE };
  delete env["B2_TEST_RECORD"];
  const app = await electron.launch({ executablePath: ELECTRON, args: [MAIN], env, timeout: 120_000 });
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow, screen }, [title, index]) => {
    const window = BrowserWindow.getAllWindows()[0]!;
    window.on("page-title-updated", (event) => event.preventDefault());
    window.setTitle(title);
    const area = screen.getPrimaryDisplay().workArea;
    const width = Math.min(1180, Math.floor(area.width / 2));
    window.setBounds({ x: area.x + index * width, y: area.y, width, height: Math.min(900, area.height) });
  }, [`Wallet ${name}`, slot] as const);
  return { app, page };
}

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function loaded(page: Page, screen: string): Promise<void> {
  await tid(page, `screen-${screen}`).waitFor({ state: "visible", timeout: 120_000 });
  await page.waitForFunction((id) => document.querySelector<HTMLElement>(`[data-testid="screen-${id}"]`)?.dataset["loaded"] === "true", screen, { timeout: 300_000 });
}

async function go(page: Page, screen: string): Promise<void> {
  await tid(page, `nav-${screen}`).click();
  await loaded(page, screen);
  await page.waitForTimeout(300);
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
  say(`  saved .cache/demo/shots/${name}.png`);
}

async function unlock(page: Page): Promise<void> {
  await loaded(page, "unlock");
  await tid(page, "unlock-password").fill(PASSWORD);
  await tid(page, "unlock-submit").click();
  await page.waitForFunction(() => (document.querySelector('[data-testid="private-address"]')?.textContent ?? "").startsWith("b2:"), null, { timeout: 120_000 });
  await loaded(page, "home");
}

/** Screenshots of every screen; the phrase screen is never captured. */
async function screenshots(a: Page, b: Page): Promise<void> {
  await rm(SHOTS, { recursive: true, force: true });
  await mkdir(SHOTS, { recursive: true });
  const blank = join(DEMO, "shots-profile");
  await rm(blank, { recursive: true, force: true });
  const fresh = await open("N", blank, 0);
  await loaded(fresh.page, "onboarding");
  await shot(fresh.page, "01-onboarding");
  await tid(fresh.page, "onboarding-create").click();
  await shot(fresh.page, "02-create");
  await tid(fresh.page, "create-back").click();
  await tid(fresh.page, "onboarding-restore").click();
  await shot(fresh.page, "03-restore");
  await fresh.app.close();
  await rm(blank, { recursive: true, force: true });

  await shot(a, "04-unlock");
  await unlock(a);
  // The first sync can finish within the screenshot: keep the shot only if "Syncing…" was still shown after it.
  let caught = (await a.locator(".big .num.syncing").count()) > 0;
  if (caught) {
    await shot(a, "05-home-syncing");
    caught = (await a.locator(".big .num.syncing").count()) > 0;
    if (!caught) await rm(join(SHOTS, "05-home-syncing.png"), { force: true });
  }
  say(caught ? "A's Home showed Syncing… before its first sync completed" : "A's first sync completed before a screenshot could catch Syncing…");
  await unlock(b);
  say("both windows reached Home after unlock");
  for (const page of [a, b]) await page.waitForFunction(() => document.querySelector(".big .num.syncing") === null, null, { timeout: 300_000 });
  await a.waitForFunction(() => document.querySelector('[data-testid^="public-balance-"]') !== null, null, { timeout: 120_000 });
  await shot(a, "06-home");
  await go(a, "shield");
  await tid(a, "shield-asset").selectOption("SOL");
  await tid(a, "shield-amount").fill("1");
  await tid(a, "shield-amount").dispatchEvent("input");
  await shot(a, "07-shield");
  await tid(a, "shield-submit").click();
  await a.waitForFunction(() => !document.querySelector<HTMLElement>('[data-done="shield"]')!.hidden || !document.querySelector<HTMLElement>('[data-testid="error"]')!.hidden, null, { timeout: 600_000 });
  await shot(a, "08-shield-result");
  const bAddress = (await tid(b, "private-address").textContent()) ?? "";
  await go(b, "receive");
  await shot(b, "09-receive");
  await go(b, "home");
  await go(a, "send");
  await tid(a, "send-to").fill(bAddress);
  await tid(a, "send-asset").selectOption("SOL");
  await tid(a, "send-amount").fill("0.25");
  await tid(a, "send-amount").dispatchEvent("input");
  await shot(a, "10-send");
  await tid(a, "send-submit").click();
  await a.waitForFunction(() => !document.querySelector<HTMLElement>('[data-done="send"]')!.hidden || !document.querySelector<HTMLElement>('[data-testid="error"]')!.hidden, null, { timeout: 600_000 });
  const sentAt = Date.now();
  await shot(a, "11-send-result");
  // Nothing is pressed in B: its auto-refresh must bring the payment and the notice.
  const arrived = await b
    .waitForFunction(() => [...document.querySelectorAll('[data-testid="notice"]')].some((node) => node.textContent === "Received 0.25 SOL"), null, { timeout: 30_000 })
    .then(() => true, () => false);
  if (arrived) await shot(b, "12-notice-b");
  const shown = await b
    .waitForFunction(() => document.querySelector('[data-testid="private-balance-SOL"]')?.textContent === "250000000" && document.querySelector(".big .num")?.textContent === "0.25", null, { timeout: Math.max(1, 30_000 - (Date.now() - sentAt)) })
    .then(() => true, () => false);
  const seconds = ((Date.now() - sentAt) / 1000).toFixed(1);
  say(`B, untouched: notice ${arrived ? "appeared" : "did NOT appear"}, Home ${shown ? "shows 0.25 SOL" : "does NOT show 0.25 SOL"}, ${seconds} s after the send was confirmed`);
  if (!arrived || !shown) throw new Error("B did not show the payment within 30 seconds");
  await shot(b, "13-home-b-auto");
  await go(a, "unshield");
  await tid(a, "unshield-own").click();
  await tid(a, "unshield-asset").selectOption("SOL");
  await tid(a, "unshield-amount").fill("0.1");
  await tid(a, "unshield-amount").dispatchEvent("input");
  await shot(a, "14-unshield");
  await go(a, "activity");
  await tid(a, "activity-refresh").click();
  await a.waitForTimeout(1500);
  await shot(a, "15-activity");
  await go(a, "settings");
  await shot(a, "16-settings");
  await go(a, "home");
  await a.waitForFunction(() => document.querySelector('[data-testid^="public-balance-"]') !== null, null, { timeout: 120_000 });
  await shot(a, "17-home-a");
}

const endpoints = endpointsFromEnv();
await localnet();
const build = spawnSync("pnpm", ["--filter", "b2-desktop", "build"], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
if (build.status !== 0) throw new Error("the app did not build");
const conn = await connect({ endpoints });
const wallets = await prepare(conn);
await fund(conn, wallets);
const windows = await Promise.all(wallets.map((wallet, index) => open(wallet.name, wallet.profile, index)));
for (const window of windows) await loaded(window.page, "unlock");

say("");
say('Two windows are open, "Wallet A" and "Wallet B", at the unlock screen.');
say(`Password for both: ${PASSWORD}`);
say("Each public account holds 5 SOL and 100 TEST (the test token).");
say("");
say("1. Unlock both windows with the password.");
say("2. In A, open Shield and shield 1 SOL.");
say("3. In B, open Receive and copy the address.");
say("4. In A, open Send, paste B's address and send 0.25 SOL.");
say("5. Watch B's Home: the payment arrives within about 15 seconds.");
say("6. In B, open Unshield and unshield 0.1 SOL (\"Use my public account\" fills in B's own address).");
say("");

const close = async () => {
  await Promise.all(windows.map((window) => window.app.close().catch(() => undefined)));
};
if (shots) {
  await screenshots(windows[0]!.page, windows[1]!.page);
  await close();
  say("screenshots done; windows closed");
  process.exit(0);
}
say("Close both windows (or press Ctrl-C) to end the demo.");
process.on("SIGINT", () => void close().then(() => process.exit(0)));
await Promise.all(windows.map((window) => new Promise((done) => window.app.process().once("exit", done))));
process.exit(0);
