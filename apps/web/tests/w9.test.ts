// Milestone W9: the one-tap wallet in the web app, headless Chromium, localnet.
// A mock Wallet Standard wallet is injected before the page loads; Face ID /
// Touch ID is a CDP virtual authenticator. The page is served at
// http://localhost (a valid WebAuthn RP ID); two small servers answer /config
// as the market makers do, with a maximum that is not a round number.

import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import { generateKeyPairSigner, getBase58Decoder, getBase58Encoder } from "@solana/kit";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../../scripts/localnet-relay.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "w9-web");
const PORT = 5183;
const ORIGIN = `http://localhost:${PORT}`;
const RELAY_PORT = 8793;
const MM_PORTS = [9811, 9812] as const;
const MESSAGE = "B2 Privacy: derive my private wallet. Only sign this on app.b2privacy.org. Version 1.";
const NOT_DETERMINISTIC = "This wallet can't be used to open B2. Create or import a wallet instead.";

const run = {
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  relay: undefined as unknown as LocalnetRelay,
  mms: [] as Server[],
  dist: join(WORK, "dist"),
  /** Every request any page or worker made: URL and body. */
  requests: [] as string[],
  logs: [] as string[],
  mockAddress: "",
};

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const loaded = (page: Page, screen: string) => tid(page, `screen-${screen}`).waitFor({ state: "visible", timeout: 180_000 });
const visiblePasswords = (page: Page) => page.locator('input[type="password"]:visible').count();

/** A Wallet Standard wallet named Phantom: its signature is SHA-512(secret ‖ message), or random bytes. */
function mockWallet(deterministic: boolean): string {
  return `(() => {
    const address = ${JSON.stringify(run.mockAddress)};
    const chains = ["solana:mainnet", "solana:devnet", "solana:localnet"];
    const account = { address, publicKey: new Uint8Array(32).fill(7), chains, features: ["solana:signMessage"] };
    const secret = new TextEncoder().encode("w9 mock wallet secret");
    window.__w9 = { signs: 0, messages: [] };
    const wallet = {
      version: "1.0.0", name: "Phantom", icon: "data:image/svg+xml;base64,PHN2Zy8+", chains, accounts: [],
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => undefined },
        "standard:events": { version: "1.0.0", on: () => () => undefined },
        "solana:signMessage": { version: "1.0.0", signMessage: async (...inputs) => {
          const message = inputs[0].message;
          window.__w9.signs++;
          window.__w9.messages.push(new TextDecoder().decode(message));
          const joined = new Uint8Array(secret.length + message.length);
          joined.set(secret); joined.set(message, secret.length);
          const signature = ${deterministic} ? new Uint8Array(await crypto.subtle.digest("SHA-512", joined)) : crypto.getRandomValues(new Uint8Array(64));
          return [{ signedMessage: message, signature }];
        } },
      },
    };
    const callback = ({ register }) => register(wallet);
    window.addEventListener("wallet-standard:app-ready", (event) => callback(event.detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
  })();`;
}

interface Opened {
  context: BrowserContext;
  page: Page;
  cdp?: CDPSession;
  authenticator?: string;
}

/** A fresh profile (or `profile`, kept on disk), optionally with the mock wallet and a virtual authenticator, at the first screen. */
async function launch(options: { profile?: string; mock?: "deterministic" | "random"; authenticator?: boolean } = {}): Promise<Opened> {
  const context = options.profile ? await chromium.launchPersistentContext(options.profile, { headless: true }) : await run.browser.newContext();
  context.on("request", (request) => run.requests.push(`${request.url()} ${request.postData() ?? ""}`));
  const page = context.pages()[0] ?? (await context.newPage());
  page.on("console", (message) => run.logs.push(message.text().slice(0, 200)));
  page.on("pageerror", (error) => run.logs.push(`pageerror ${error.message}`));
  if (options.mock) await context.addInitScript({ content: mockWallet(options.mock === "deterministic") });
  const opened: Opened = { context, page };
  if (options.authenticator) {
    opened.cdp = await context.newCDPSession(page);
    await opened.cdp.send("WebAuthn.enable", { enableUI: false });
    opened.authenticator = (await opened.cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    })).authenticatorId;
  }
  await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await loaded(page, "send-privately");
  return opened;
}

async function openWallet(page: Page): Promise<void> {
  await tid(page, "move-open-wallet").click();
}

async function homeAddress(page: Page): Promise<string> {
  await loaded(page, "home");
  await page.waitForFunction(() => (document.querySelector('[data-testid="private-address"]')?.textContent ?? "").length > 10, null, { timeout: 120_000 });
  return ((await tid(page, "private-address").textContent()) ?? "").trim();
}

/** Create, then "Skip for now" on "Save your private key" (the banner stays). */
async function createWallet(page: Page): Promise<string> {
  await openWallet(page);
  await loaded(page, "onboarding");
  await tid(page, "onboarding-create").click();
  await loaded(page, "save-key");
  await tid(page, "savekey-skip").click();
  return homeAddress(page);
}

async function reload(page: Page): Promise<void> {
  await page.reload({ waitUntil: "domcontentloaded" });
  await loaded(page, "send-privately");
}

/** The backup sheet's private key and recovery phrase, revealed. */
async function revealBackup(page: Page): Promise<{ privateKey: string; phrase: string }> {
  await tid(page, "backup-banner").click();
  await tid(page, "backup-sheet").waitFor({ state: "visible" });
  expect(await tid(page, "backup-key").getAttribute("data-revealed"), "the key is blurred until tapped").toBe("false");
  await tid(page, "backup-reveal-key").click();
  await expect.poll(() => tid(page, "backup-key").getAttribute("data-revealed")).toBe("true");
  const privateKey = ((await tid(page, "backup-key").textContent()) ?? "").trim();
  await tid(page, "backup-tab-phrase").click();
  await tid(page, "backup-reveal-phrase").click();
  await expect.poll(() => tid(page, "backup-phrase").getAttribute("data-revealed")).toBe("true");
  const phrase = ((await tid(page, "backup-phrase").textContent()) ?? "").trim();
  return { privateKey, phrase };
}

/** Everything the page can read back: IndexedDB (every store, every value), localStorage and sessionStorage, as text. */
async function storageText(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const text = (value: unknown): string => {
      if (value instanceof Uint8Array) return `${hex(value)} ${new TextDecoder().decode(value)}`;
      if (value instanceof ArrayBuffer) return text(new Uint8Array(value));
      if (value instanceof CryptoKey) return `[CryptoKey ${value.extractable}]`;
      if (typeof value === "string") return value;
      return JSON.stringify(value, (_key, inner) => (inner instanceof Uint8Array ? hex(inner) : typeof inner === "bigint" ? inner.toString() : inner));
    };
    const out: string[] = [];
    for (const info of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(info.name!);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const name of db.objectStoreNames) {
        const entries = await new Promise<[IDBValidKey, unknown][]>((resolve) => {
          const all: [IDBValidKey, unknown][] = [];
          const cursor = db.transaction(name).objectStore(name).openCursor();
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at) return resolve(all);
            all.push([at.key, at.value]);
            at.continue();
          };
        });
        for (const [key, value] of entries) out.push(`${info.name}/${name}/${String(key)}: ${text(value)}`);
      }
      db.close();
    }
    for (const storage of [localStorage, sessionStorage]) for (let index = 0; index < storage.length; index++) out.push(`${storage.key(index)}: ${storage.getItem(storage.key(index)!)}`);
    return out.join("\n");
  });
}

/** The device key as IndexedDB keeps it: whether it says it is extractable, and whether exportKey refuses it. */
async function deviceKey(page: Page): Promise<{ present: boolean; extractable?: boolean; exportRefused?: boolean }> {
  return page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((info) => info.name === "b2-wallet")) return { present: false };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("b2-wallet");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains("meta")) return { present: false };
      const read = (key: string) =>
        new Promise<unknown>((resolve) => {
          const request = db.transaction("meta").objectStore("meta").get(key);
          request.onsuccess = () => resolve(request.result);
        });
      const key = (await read("device-key")) as CryptoKey | undefined;
      const record = await read("device");
      if (!key) return { present: record !== undefined };
      const refused = await crypto.subtle.exportKey("raw", key).then(() => false, () => true);
      return { present: true, extractable: key.extractable, exportRefused: refused };
    } finally {
      db.close();
    }
  });
}

/** One /config server answering as a market maker does, with `maxMoveLamports`. */
function fakeMm(port: number, role: "entry" | "exit", maxMoveLamports: string): Promise<Server> {
  const terms = { role, spreadBps: 7.5, minSpreadLamports: "150000", protocolFeeBps: 25, minMoveLamports: "10000000", maxMoveLamports, minPartPayoutLamports: "2000000", deadlines: { entryRefundSlots: "200", entryLateClaimSlots: "400", exitRefundSlots: "80" } };
  const server = createServer((request, response) => {
    const headers = { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin", "content-type": "application/json" };
    if (request.url?.startsWith("/config")) return response.writeHead(200, headers).end(JSON.stringify(terms));
    response.writeHead(404, headers).end("{}");
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  run.mockAddress = (await generateKeyPairSigner()).address;
  run.relay = await startRelay({ port: RELAY_PORT, limits: GENEROUS_LIMITS });
  run.mms = [await fakeMm(MM_PORTS[0], "entry", "2049999999"), await fakeMm(MM_PORTS[1], "exit", "3000000000")];
  const built = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", run.dist, "--relay", `http://127.0.0.1:${RELAY_PORT}`, "--entry-mm", `http://127.0.0.1:${MM_PORTS[0]}`, "--exit-mm", `http://127.0.0.1:${MM_PORTS[1]}`], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  if (built.status !== 0) throw new Error("build:web failed");
  run.server = await serveApp(run.dist, { port: PORT });
  run.browser = await chromium.launch();
}, 900_000);

afterAll(async () => {
  await run.browser?.close();
  await run.server?.close();
  for (const server of run.mms) await new Promise((resolve) => server.close(resolve));
  await run.relay?.stop();
});

describe("W9: one-tap wallet, no password, stay signed in", () => {
  it("T1 create: one click from the entry screen creates the wallet (then Save your private key, then Home); no password field anywhere", async () => {
    const { context, page } = await launch();
    await openWallet(page);
    await loaded(page, "onboarding");
    expect(await tid(page, "onboarding-create").textContent()).toContain("Create wallet");
    expect(await tid(page, "onboarding-restore").textContent()).toBe("Import wallet");
    expect(await tid(page, "onboarding-connect").isHidden(), "no Wallet Standard wallet installed: no link").toBe(true);
    expect(await visiblePasswords(page)).toBe(0);
    await tid(page, "onboarding-create").click();
    await loaded(page, "save-key");
    expect(await visiblePasswords(page)).toBe(0);
    await tid(page, "savekey-skip").click();
    const address = await homeAddress(page);
    expect(address).toMatch(/^b2:/);
    expect(await visiblePasswords(page)).toBe(0);
    expect(await tid(page, "screen-phrase").isHidden()).toBe(true);
    await expect.poll(() => tid(page, "backup-banner").isVisible()).toBe(true);
    expect(await tid(page, "backup-banner").textContent()).toContain("Back up your private key. It is the only way to recover this wallet.");
    await context.close();
  }, 600_000);

  let backup: { privateKey: string; phrase: string; address: string };

  it("T2 stay signed in, T3 storage: after a reload and a new browser on the same profile, Open wallet shows Home with the same address; no seed in plaintext, the device key is non-extractable", async () => {
    const profile = await mkdtemp(join(WORK, "t2-"));
    let opened = await launch({ profile });
    const address = await createWallet(opened.page);
    await reload(opened.page);
    await openWallet(opened.page);
    expect(await homeAddress(opened.page)).toBe(address);
    expect(await tid(opened.page, "screen-unlock").isHidden()).toBe(true);
    expect(await visiblePasswords(opened.page)).toBe(0);
    await opened.context.close();

    opened = await launch({ profile });
    await openWallet(opened.page);
    expect(await homeAddress(opened.page), "the same wallet after the browser was closed").toBe(address);
    expect(await tid(opened.page, "screen-unlock").isHidden()).toBe(true);

    const secrets = await revealBackup(opened.page);
    expect(secrets.phrase.split(" ")).toHaveLength(24);
    expect(secrets.privateKey).toMatch(/^[1-9A-HJ-NP-Za-km-z]{40,50}$/);
    await tid(opened.page, "backup-close").click();
    const stored = await storageText(opened.page);
    const seed = new Uint8Array(getBase58Encoder().encode(secrets.privateKey));
    const seedHex = Buffer.from(seed).toString("hex");
    for (const [what, value] of [["phrase", secrets.phrase], ["private key", secrets.privateKey], ["seed (hex)", seedHex], ["first words", secrets.phrase.split(" ").slice(0, 4).join(" ")]] as const) {
      expect(stored.includes(value), `no ${what} in IndexedDB or localStorage`).toBe(false);
    }
    expect(await deviceKey(opened.page)).toEqual({ present: true, extractable: false, exportRefused: true });
    backup = { ...secrets, address };
    await opened.context.close();
  }, 900_000);

  it("T4 backup: the banner stays until I saved it; the private key and the phrase import to the same wallet in fresh profiles", async () => {
    const profile = await mkdtemp(join(WORK, "t4-"));
    const opened = await launch({ profile });
    await createWallet(opened.page);
    expect(await tid(opened.page, "backup-banner").isVisible()).toBe(true);
    await revealBackup(opened.page);
    await tid(opened.page, "backup-close").click();
    await reload(opened.page);
    await openWallet(opened.page);
    await homeAddress(opened.page);
    await opened.page.waitForTimeout(1_000);
    expect(await tid(opened.page, "backup-banner").isVisible(), "not saved yet: the banner stays").toBe(true);
    await tid(opened.page, "backup-banner").click();
    await tid(opened.page, "backup-saved").check();
    await tid(opened.page, "backup-close").click();
    await expect.poll(() => tid(opened.page, "backup-banner").isHidden()).toBe(true);
    await tid(opened.page, "nav-settings").click();
    await loaded(opened.page, "settings");
    await expect.poll(() => tid(opened.page, "settings-backup").isVisible(), { message: "the sheet stays in Settings" }).toBe(true);
    await reload(opened.page);
    await openWallet(opened.page);
    await homeAddress(opened.page);
    await opened.page.waitForTimeout(1_000);
    expect(await tid(opened.page, "backup-banner").isHidden()).toBe(true);
    await opened.context.close();

    for (const secret of [backup.privateKey, backup.phrase]) {
      const fresh = await launch();
      await openWallet(fresh.page);
      await loaded(fresh.page, "onboarding");
      await tid(fresh.page, "onboarding-restore").click();
      await loaded(fresh.page, "import");
      await tid(fresh.page, "import-secret").fill(secret);
      await expect.poll(() => tid(fresh.page, "import-submit").isEnabled()).toBe(true);
      await tid(fresh.page, "import-submit").click();
      expect(await homeAddress(fresh.page), "the same wallet").toBe(backup.address);
      await fresh.context.close();
    }
  }, 900_000);

  it("T5 import: a private key, a pasted phrase, and invalid input", async () => {
    const { context, page } = await launch();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    await openWallet(page);
    await loaded(page, "onboarding");
    await tid(page, "onboarding-restore").click();
    await loaded(page, "import");
    const message = () => tid(page, "import-message").textContent();
    for (const [input, expected] of [
      ["not a key at all!", /not a private key or a recovery phrase/],
      [backup.phrase.split(" ").slice(0, 11).join(" "), /12 or 24 words, not 11/],
      [`${backup.phrase.split(" ").slice(0, 23).join(" ")} zoo`, /not valid/],
      [getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(64))), /Solana account key/],
    ] as const) {
      await tid(page, "import-secret").fill(input);
      await expect.poll(message).toMatch(expected);
      expect(await tid(page, "import-submit").isDisabled()).toBe(true);
      expect(await tid(page, "import-message").getAttribute("data-state")).toBe("invalid");
    }
    await tid(page, "import-secret").fill(backup.privateKey);
    await expect.poll(message).toBe("Private key");
    await tid(page, "import-secret").fill("");
    await page.evaluate((text) => navigator.clipboard.writeText(text), backup.phrase);
    await tid(page, "import-paste").click();
    await expect.poll(message).toBe("Recovery phrase · 24 words");
    await tid(page, "import-submit").click();
    expect(await homeAddress(page)).toBe(backup.address);
    expect(await tid(page, "import-secret").inputValue(), "the field is emptied").toBe("");
    await context.close();
  }, 600_000);

  it("T6 continue with a wallet: hidden by default; with B2_CONNECT_WALLET=1 derives deterministically; reopening on the default build keeps working and shows Back up your private key now in Settings; B2_EXPOSE_BRIDGE=0 hides window.b2", async () => {
    // Default build (flag off): even with Phantom installed, "Continue with" is hidden.
    const hidden = await launch({ mock: "deterministic" });
    await openWallet(hidden.page);
    await loaded(hidden.page, "onboarding");
    await hidden.page.waitForTimeout(400);
    expect(await tid(hidden.page, "onboarding-connect").isHidden(), "hidden when B2_CONNECT_WALLET is off").toBe(true);
    await hidden.context.close();

    // Production bridge mode (B2_EXPOSE_BRIDGE=0): window.b2 is absent and the UI talks through module scope.
    const prodLike = join(WORK, "dist-no-global");
    const builtNoGlobal = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", prodLike, "--relay", `http://127.0.0.1:${RELAY_PORT}`, "--entry-mm", `http://127.0.0.1:${MM_PORTS[0]}`, "--exit-mm", `http://127.0.0.1:${MM_PORTS[1]}`], {
      cwd: ROOT,
      env: { ...process.env, B2_EXPOSE_BRIDGE: "0" },
      stdio: ["ignore", "ignore", "inherit"],
    });
    if (builtNoGlobal.status !== 0) throw new Error("build:web B2_EXPOSE_BRIDGE=0 failed");
    await run.server?.close();
    run.server = await serveApp(prodLike, { port: PORT });
    const scoped = await launch({ mock: "deterministic" });
    expect(await scoped.page.evaluate(() => typeof (window as unknown as { b2?: unknown }).b2)).toBe("undefined");
    expect(await createWallet(scoped.page)).toMatch(/^b2:/);
    await scoped.context.close();

    // Flag-on build (B2_CONNECT_WALLET=1): derivation code still works; reopening on the default flag-off build keeps working and shows the Settings backup notice.
    const connectDist = join(WORK, "dist-connect");
    const builtConnect = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", connectDist, "--relay", `http://127.0.0.1:${RELAY_PORT}`, "--entry-mm", `http://127.0.0.1:${MM_PORTS[0]}`, "--exit-mm", `http://127.0.0.1:${MM_PORTS[1]}`], {
      cwd: ROOT,
      env: { ...process.env, B2_CONNECT_WALLET: "1" },
      stdio: ["ignore", "ignore", "inherit"],
    });
    if (builtConnect.status !== 0) throw new Error("build:web B2_CONNECT_WALLET=1 failed");
    await run.server?.close();
    run.server = await serveApp(connectDist, { port: PORT });

    const before = run.requests.length;
    const profile = await mkdtemp(join(WORK, "t6-"));
    const a = await launch({ profile, mock: "deterministic" });
    await openWallet(a.page);
    await loaded(a.page, "onboarding");
    await expect.poll(() => tid(a.page, "onboarding-connect").textContent()).toBe("Continue with Phantom");
    await tid(a.page, "onboarding-connect").click();
    await loaded(a.page, "save-key");
    await tid(a.page, "savekey-saved").check();
    await tid(a.page, "savekey-continue").click();
    const address = await homeAddress(a.page);
    expect(await a.page.evaluate(() => (window as unknown as { __w9: { signs: number; messages: string[] } }).__w9)).toEqual({ signs: 2, messages: [MESSAGE, MESSAGE] });

    const b = await launch({ mock: "deterministic" });
    await openWallet(b.page);
    await loaded(b.page, "onboarding");
    await tid(b.page, "onboarding-connect").click();
    await loaded(b.page, "save-key");
    await tid(b.page, "savekey-skip").click();
    expect(await homeAddress(b.page), "the same wallet gives the same B2 address").toBe(address);
    await b.context.close();

    const c = await launch({ mock: "random" });
    await openWallet(c.page);
    await loaded(c.page, "onboarding");
    await tid(c.page, "onboarding-connect").click();
    await expect.poll(() => tid(c.page, "error").textContent(), { timeout: 60_000 }).toBe(NOT_DETERMINISTIC);
    expect(await tid(c.page, "screen-onboarding").isVisible()).toBe(true);
    expect(await c.page.evaluate(async () => ((await (window as unknown as { b2: { syncStatus(): Promise<{ value: { wallet: boolean } }> } }).b2.syncStatus()).value.wallet)), "nothing derived").toBe(false);
    await c.context.close();

    // Switch back to the default flag-off build: existing derived wallet still opens and Settings shows "Back up your private key now".
    await run.server?.close();
    run.server = await serveApp(run.dist, { port: PORT });
    await reload(a.page);
    await openWallet(a.page);
    expect(await homeAddress(a.page)).toBe(address);
    expect(await a.page.evaluate(() => (window as unknown as { __w9: { signs: number } }).__w9.signs), "no second signature after a reload").toBe(0);
    await tid(a.page, "nav-settings").click();
    await loaded(a.page, "settings");
    await tid(a.page, "settings-derived-notice").waitFor({ state: "visible" });
    expect(await tid(a.page, "settings-derived-notice").textContent()).toContain("Back up your private key now");
    await tid(a.page, "settings-derived-notice").click();
    await tid(a.page, "backup-sheet").waitFor({ state: "visible" });
    await tid(a.page, "backup-close").click();
    const stored = await storageText(a.page);
    expect(stored.includes(run.mockAddress), "the connected address is not stored").toBe(false);
    await a.context.close();

    const requests = run.requests.slice(before);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.filter((entry) => entry.includes(run.mockAddress)), "the connected address is in no request").toEqual([]);
  }, 900_000);

  it("T7 optional protection: gates send, shield, sign out and backupSecrets (even with requireUV off once a passkey is registered); Lock when I close the tab asks on reopen", async () => {
    const profile = await mkdtemp(join(WORK, "t7-"));
    let opened = await launch({ profile, authenticator: true });
    const address = await createWallet(opened.page);
    await tid(opened.page, "nav-settings").click();
    await loaded(opened.page, "settings");
    await tid(opened.page, "settings-protection").waitFor({ state: "visible", timeout: 60_000 });
    expect(await tid(opened.page, "settings-protection").textContent()).toContain("Require Face ID / Touch ID to send, withdraw, make private and show the private key");
    await tid(opened.page, "settings-require-uv").check();
    await expect.poll(() => opened.page.evaluate(() => JSON.parse(localStorage.getItem("b2-protection") ?? "{}").requireUV)).toBe(true);
    const to = (await generateKeyPairSigner()).address;
    const send = () => opened.page.evaluate((destination) => (window as unknown as { b2: { send(arg: unknown): Promise<{ ok: boolean; code?: string }> } }).b2.send({ to: destination, asset: "SOL", amount: "1000000" }), to);
    const shield = () => opened.page.evaluate(() => (window as unknown as { b2: { shield(arg: unknown): Promise<{ ok: boolean; code?: string }> } }).b2.shield({ asset: "SOL", amount: "1000000" }));
    const remove = () => opened.page.evaluate(() => (window as unknown as { b2: { removeWallet(): Promise<{ ok: boolean; code?: string }> } }).b2.removeWallet());
    const backup = () => opened.page.evaluate(() => (window as unknown as { b2: { backupSecrets(): Promise<{ ok: boolean; code?: string }> } }).b2.backupSecrets());
    await opened.cdp!.send("WebAuthn.setUserVerified", { authenticatorId: opened.authenticator!, isUserVerified: false });
    expect((await send()).code, "send blocked without user verification").toBe("NOT_VERIFIED");
    expect((await shield()).code, "shield (make private) blocked without user verification").toBe("NOT_VERIFIED");
    expect((await remove()).code, "removeWallet / sign out blocked without user verification").toBe("NOT_VERIFIED");
    expect((await backup()).code, "backupSecrets blocked without user verification").toBe("NOT_VERIFIED");
    await opened.cdp!.send("WebAuthn.setUserVerified", { authenticatorId: opened.authenticator!, isUserVerified: true });
    const sent = await send();
    expect(sent.code, "verified: the send goes to the engine").not.toBe("NOT_VERIFIED");

    // Turn requireUV off (passkey stays registered) and turn lockOnClose on: backupSecrets still requires verification.
    await tid(opened.page, "settings-lock-close").check();
    await expect.poll(() => opened.page.evaluate(() => JSON.parse(localStorage.getItem("b2-protection") ?? "{}").lockOnClose)).toBe(true);
    await tid(opened.page, "settings-require-uv").uncheck();
    await expect.poll(() => opened.page.evaluate(() => JSON.parse(localStorage.getItem("b2-protection") ?? "{}").requireUV)).toBe(false);
    await opened.cdp!.send("WebAuthn.setUserVerified", { authenticatorId: opened.authenticator!, isUserVerified: false });
    expect((await backup()).code, "passkey registered: backupSecrets still requires verification with requireUV off").toBe("NOT_VERIFIED");
    await opened.cdp!.send("WebAuthn.setUserVerified", { authenticatorId: opened.authenticator!, isUserVerified: true });
    expect((await backup()).ok, "verified: backupSecrets returns secrets").toBe(true);
    await reload(opened.page);
    await openWallet(opened.page);
    expect(await homeAddress(opened.page), "a reload is not a close").toBe(address);
    const { credentials } = await opened.cdp!.send("WebAuthn.getCredentials", { authenticatorId: opened.authenticator! });
    expect(credentials.length).toBe(1);
    await opened.context.close();

    opened = await launch({ profile, authenticator: true });
    for (const credential of credentials) await opened.cdp!.send("WebAuthn.addCredential", { authenticatorId: opened.authenticator!, credential });
    await openWallet(opened.page);
    await loaded(opened.page, "unlock");
    expect(await tid(opened.page, "unlock-device").isVisible()).toBe(true);
    expect(await visiblePasswords(opened.page)).toBe(0);
    await tid(opened.page, "unlock-device").click();
    expect(await homeAddress(opened.page)).toBe(address);
    await opened.context.close();
  }, 900_000);

  it("T8 sign out: not without the checkbox; then the seed and the device key are gone and the entry screen shows", async () => {
    const { context, page } = await launch();
    await createWallet(page);
    await tid(page, "nav-settings").click();
    await loaded(page, "settings");
    await tid(page, "settings-signout").click();
    await tid(page, "signout-sheet").waitFor({ state: "visible" });
    expect(await tid(page, "signout-confirm").isDisabled()).toBe(true);
    await page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-testid="signout-confirm"]')!.click());
    await page.waitForTimeout(1_000);
    expect(await tid(page, "signout-sheet").isVisible(), "not confirmed without the checkbox").toBe(true);
    expect((await deviceKey(page)).present).toBe(true);
    await tid(page, "signout-check").check();
    await tid(page, "signout-confirm").click();
    await loaded(page, "onboarding");
    expect(await deviceKey(page)).toEqual({ present: false });
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    await reload(page);
    await openWallet(page);
    await loaded(page, "onboarding");
    await context.close();
  }, 600_000);

  it("T9 a password wallet from before still unlocks, and Remove password and stay signed in works (declining keeps the password)", async () => {
    const PASSWORD = "correct horse battery 9";
    const makePasswordWallet = async () => {
      const opened = await launch();
      const created = await opened.page.evaluate((password) => (window as unknown as { b2: { create(arg: unknown): Promise<{ ok: boolean; value: { address: string } }> } }).b2.create({ password }), PASSWORD);
      expect(created.ok).toBe(true);
      await reload(opened.page);
      await openWallet(opened.page);
      await loaded(opened.page, "unlock");
      expect(await tid(opened.page, "unlock-password").isVisible()).toBe(true);
      await tid(opened.page, "unlock-password").fill(PASSWORD);
      await tid(opened.page, "unlock-submit").click();
      await loaded(opened.page, "stay-signed-in");
      return { ...opened, address: created.value.address };
    };

    const kept = await makePasswordWallet();
    await tid(kept.page, "keep-password").click();
    expect(await homeAddress(kept.page)).toBe(kept.address);
    await reload(kept.page);
    await openWallet(kept.page);
    await loaded(kept.page, "unlock");
    expect(await tid(kept.page, "unlock-password").isVisible(), "declined: the password stays").toBe(true);
    await kept.context.close();

    const removed = await makePasswordWallet();
    await tid(removed.page, "remove-password").click();
    expect(await homeAddress(removed.page)).toBe(removed.address);
    await reload(removed.page);
    await openWallet(removed.page);
    expect(await homeAddress(removed.page), "signed in, no password").toBe(removed.address);
    expect(await visiblePasswords(removed.page)).toBe(0);
    await removed.context.close();
  }, 900_000);

  it("T10 Send privately shows the maximum with the shared formatter (4 decimals, rounded down); validation uses the exact value", async () => {
    const { context, page } = await launch();
    const line = () => tid(page, "move-amount-message").textContent();
    await expect.poll(line, { timeout: 120_000 }).toBe("Min 0.01 SOL · Max 2.0499 SOL");
    await tid(page, "move-amount").fill("2.0499");
    await expect.poll(line).toBe("Min 0.01 SOL · Max 2.0499 SOL");
    await tid(page, "move-amount").fill("2.05");
    await expect.poll(line).toBe("The maximum is 2.0499 SOL.");
    await tid(page, "move-amount").fill("0.12345");
    await expect.poll(line).toBe("Use at most 4 digits after the point.");
    await context.close();
  }, 300_000);
});

/** A password wallet as W9 found it: made through the old create call, then the page reloaded at the unlock screen. */
async function passwordWallet(password: string): Promise<Opened & { address: string; phrase: string }> {
  const opened = await launch();
  const created = await opened.page.evaluate((secret) => (window as unknown as { b2: { create(arg: unknown): Promise<{ ok: boolean; value: { address: string; phrase: string } }> } }).b2.create({ password: secret }), password);
  expect(created.ok).toBe(true);
  await reload(opened.page);
  await openWallet(opened.page);
  await loaded(opened.page, "unlock");
  return { ...opened, address: created.value.address, phrase: created.value.phrase };
}

/** Puts a "Send privately" transfer record in this profile's IndexedDB, as the move runner keeps one. */
async function storeTransfer(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("b2-wallet");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("meta", "readwrite");
      tx.objectStore("meta").put({ code: "w10b-test-transfer", phase: "deposit", amount: "20000000", level: "fast" }, "send-privately");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
}

async function metaKeys(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("b2-wallet");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const keys = await new Promise<string[]>((resolve) => {
      const request = db.transaction("meta").objectStore("meta").getAllKeys();
      request.onsuccess = () => resolve(request.result.map(String));
    });
    db.close();
    return keys.sort();
  });
}

describe("W10b: the private key right after create, and a way out of a forgotten password", () => {
  it("T1 Create shows Save your private key before Home: blurred until revealed, Copy copies the exact key, Continue only after the checkbox, then no banner", async () => {
    const { context, page } = await launch();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    await openWallet(page);
    await loaded(page, "onboarding");
    await tid(page, "onboarding-create").click();
    await loaded(page, "save-key");
    expect(await tid(page, "screen-home").isHidden()).toBe(true);
    expect(await page.locator("[data-testid='screen-save-key'] .muted").textContent()).toBe("This key is the only way to recover your wallet. B2 cannot reset it.");
    expect(await tid(page, "savekey-key").getAttribute("data-revealed")).toBe("false");
    expect(await tid(page, "savekey-continue").isDisabled()).toBe(true);

    await tid(page, "savekey-copy-key").click();
    await expect.poll(() => tid(page, "savekey-copy-key").textContent()).toBe("Copied");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toMatch(/^[1-9A-HJ-NP-Za-km-z]{40,50}$/);
    expect(await tid(page, "savekey-key").textContent(), "copying does not reveal").not.toBe(copied);
    expect(await tid(page, "savekey-key").getAttribute("data-revealed")).toBe("false");
    await tid(page, "savekey-reveal-key").click();
    await expect.poll(() => tid(page, "savekey-key").textContent()).toBe(copied);
    await page.waitForTimeout(2_300);
    expect(await tid(page, "savekey-copy-key").textContent(), "Copied for two seconds").toBe("Copy");
    await tid(page, "savekey-tab-phrase").click();
    expect(await tid(page, "savekey-phrase").getAttribute("data-revealed")).toBe("false");
    await tid(page, "savekey-reveal-phrase").click();
    await expect.poll(async () => ((await tid(page, "savekey-phrase").textContent()) ?? "").split(" ").length).toBe(24);

    await page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-testid="savekey-continue"]')!.click());
    expect(await tid(page, "screen-save-key").isVisible(), "not without the checkbox").toBe(true);
    await tid(page, "savekey-saved").check();
    expect(await tid(page, "savekey-continue").isEnabled()).toBe(true);
    await tid(page, "savekey-continue").click();
    const address = await homeAddress(page);
    await page.waitForTimeout(1_000);
    expect(await tid(page, "backup-banner").isHidden(), "saved: no banner").toBe(true);
    expect(await tid(page, "savekey-key").textContent(), "the key left the page").not.toBe(copied);

    const fresh = await launch();
    await openWallet(fresh.page);
    await loaded(fresh.page, "onboarding");
    await tid(fresh.page, "onboarding-restore").click();
    await tid(fresh.page, "import-secret").fill(copied);
    await expect.poll(() => tid(fresh.page, "import-submit").isEnabled()).toBe(true);
    await tid(fresh.page, "import-submit").click();
    expect(await homeAddress(fresh.page), "the copied key is this wallet's").toBe(address);
    expect(await tid(fresh.page, "screen-save-key").isHidden(), "not shown after Import").toBe(true);
    await fresh.context.close();
    await context.close();
  }, 600_000);

  it("T2 Skip for now reaches Home with the banner", async () => {
    const { context, page } = await launch();
    await openWallet(page);
    await loaded(page, "onboarding");
    await tid(page, "onboarding-create").click();
    await loaded(page, "save-key");
    await tid(page, "savekey-skip").click();
    await homeAddress(page);
    await expect.poll(() => tid(page, "backup-banner").isVisible()).toBe(true);
    await context.close();
  }, 300_000);

  it("T3 an old password wallet: Forgot password? with its key opens it, without a password from then on; another wallet's key is refused", async () => {
    const locked = await passwordWallet("forgotten password 1");
    expect(await tid(locked.page, "unlock-forgot").isVisible()).toBe(true);
    expect(await tid(locked.page, "unlock-different").isVisible()).toBe(true);
    await tid(locked.page, "unlock-forgot").click();
    await loaded(locked.page, "import");
    expect(await locked.page.locator("[data-testid='screen-import'] .solo-title").textContent()).toBe("Import your private key");
    const other = getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(32)));
    await tid(locked.page, "import-secret").fill(other);
    await expect.poll(() => tid(locked.page, "import-submit").isEnabled()).toBe(true);
    await tid(locked.page, "import-submit").click();
    await expect.poll(() => tid(locked.page, "error").textContent(), { timeout: 120_000 }).toBe("That key belongs to another wallet, not this one.");
    expect(await tid(locked.page, "screen-import").isVisible()).toBe(true);
    expect(await metaKeys(locked.page)).toContain("keystore");

    const key = getBase58Decoder().decode(mnemonicToEntropy(locked.phrase, wordlist));
    await tid(locked.page, "import-secret").fill(key);
    await expect.poll(() => tid(locked.page, "import-message").textContent()).toBe("Private key");
    await tid(locked.page, "import-submit").click();
    expect(await homeAddress(locked.page)).toBe(locked.address);
    await reload(locked.page);
    await openWallet(locked.page);
    expect(await homeAddress(locked.page), "no password from then on").toBe(locked.address);
    expect(await visiblePasswords(locked.page)).toBe(0);
    const keys = await metaKeys(locked.page);
    expect(keys).not.toContain("keystore");
    expect(keys).toContain("device");
    await locked.context.close();
  }, 600_000);

  it("T4 Use a different wallet: not without the checkbox; removes the locked wallet and keeps a stored Send privately transfer", async () => {
    const locked = await passwordWallet("forgotten password 2");
    await storeTransfer(locked.page);
    await tid(locked.page, "unlock-different").click();
    await tid(locked.page, "different-sheet").waitFor({ state: "visible" });
    expect(await tid(locked.page, "different-sheet").textContent()).toContain("This removes the locked wallet from this device. Without its private key or password it cannot be recovered.");
    expect(await tid(locked.page, "different-transfer").isVisible(), "the stored transfer is named").toBe(true);
    expect(await tid(locked.page, "different-confirm").isDisabled()).toBe(true);
    await locked.page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-testid="different-confirm"]')!.click());
    await locked.page.waitForTimeout(1_000);
    expect(await tid(locked.page, "different-sheet").isVisible(), "not without the checkbox").toBe(true);
    expect(await metaKeys(locked.page)).toContain("keystore");
    await tid(locked.page, "different-check").check();
    await tid(locked.page, "different-confirm").click();
    await loaded(locked.page, "onboarding");
    for (const id of ["onboarding-create", "onboarding-restore"]) expect(await tid(locked.page, id).isVisible()).toBe(true);
    const keys = await metaKeys(locked.page);
    expect(keys.filter((key) => ["keystore", "device", "device-key", "backed-up"].includes(key)), "the locked wallet is gone").toEqual([]);
    expect(keys, "the transfer stays").toContain("send-privately");
    await locked.context.close();
  }, 600_000);
});
