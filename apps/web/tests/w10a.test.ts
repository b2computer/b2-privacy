// Milestone W10a: Home and Receive in the web app, headless Chromium, localnet.

import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { generateKeyPairSigner } from "@solana/kit";
import { qrSvg } from "../src/qr.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "w10a-web");
const PORT = 5186;
const ORIGIN = `http://localhost:${PORT}`;
const RPC = process.env["ZOLANA_ENDPOINT"] ?? "http://127.0.0.1:8899";

const run = {
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  context: undefined as unknown as BrowserContext,
  page: undefined as unknown as Page,
  solana: "",
  b2: "",
};

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const loaded = (page: Page, screen: string) => tid(page, `screen-${screen}`).waitFor({ state: "visible", timeout: 180_000 });
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

async function airdrop(address: string, lamports: number): Promise<void> {
  const call = async (method: string, params: unknown[]) => ((await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as { result: unknown }).result;
  const signature = (await call("requestAirdrop", [address, lamports])) as string;
  for (let i = 0; i < 60; i++) {
    const status = ((await call("getSignatureStatuses", [[signature]])) as { value: ({ confirmationStatus?: string } | null)[] }).value[0];
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("airdrop not confirmed");
}

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  const dist = join(WORK, "dist");
  const built = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", dist, "--relay", "http://127.0.0.1:8799"], { cwd: ROOT, env: { ...process.env, B2_SEND_PRIVATELY: "0" }, stdio: ["ignore", "ignore", "inherit"] });
  if (built.status !== 0) throw new Error("build:web failed");
  run.server = await serveApp(dist, { port: PORT });
  run.browser = await chromium.launch();
  run.context = await run.browser.newContext({ viewport: { width: 390, height: 844 } });
  await run.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  run.page = await run.context.newPage();
  await run.page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
  await loaded(run.page, "onboarding");
  await tid(run.page, "onboarding-create").click();
  await loaded(run.page, "save-key");
  await tid(run.page, "savekey-skip").click();
  await loaded(run.page, "home");
  await run.page.waitForFunction(() => (document.querySelector('[data-testid="public-address"]')?.textContent ?? "").length > 30, null, { timeout: 120_000 });
  run.solana = ((await tid(run.page, "public-address").textContent()) ?? "").trim();
  run.b2 = ((await tid(run.page, "private-address").textContent()) ?? "").trim();
}, 900_000);

afterAll(async () => {
  await run.browser?.close();
  await run.server?.close();
});

describe("W10a: clean home and receive", () => {
  it("T1 Home shows the Solana address, Private and Public; Copy puts the full address on the clipboard", async () => {
    const { page } = run;
    await airdrop(run.solana, 1_000_000_000);
    await tid(page, "nav-receive").click();
    await tid(page, "nav-home").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="public-balance-SOL"]')?.textContent === "1000000000", null, { timeout: 60_000 });
    expect(await tid(page, "home-copy-solana").textContent()).toContain(run.solana.slice(0, 4));
    expect(await tid(page, "home-private").isVisible()).toBe(true);
    expect(await tid(page, "home-public").isVisible()).toBe(true);
    expect(await tid(page, "home-private").textContent()).toContain("Private");
    expect(await tid(page, "home-public").textContent()).toContain("Public");
    expect(await tid(page, "home-shield-public").isVisible(), "Make private, above the fee reserve").toBe(true);
    expect(await tid(page, "home-total").textContent()).toContain("1");
    const labels = await page.locator('[data-testid="screen-home"] .pills button:not([hidden])').allTextContents();
    expect(labels.map((label) => label.trim())).toEqual(["Send", "Receive", "Make private", "Withdraw"]);
    const nav = await Promise.all(["home", "send", "receive", "shield", "unshield", "activity", "settings"].map(async (name) => ((await tid(page, `nav-${name}`).textContent()) ?? "").trim()));
    expect(nav).toEqual(["Home", "Send", "Receive", "Make private", "Withdraw", "Activity", "Settings"]);
    await tid(page, "home-copy-solana").click();
    expect(await clipboard(page)).toBe(run.solana);
    expect(await tid(page, "home-copy-solana").textContent()).toContain("Copied");
    await tid(page, "home-shield-public").click();
    await loaded(page, "shield");
    await tid(page, "nav-home").click();
    await loaded(page, "home");
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "fits 390 px").toBeLessThanOrEqual(390);
  });

  it("T2 Receive shows both cards; each Copy copies its full address; the QR code encodes the Solana address", async () => {
    const { page } = run;
    await tid(page, "nav-receive").click();
    await loaded(page, "receive");
    await page.waitForFunction(() => (document.querySelector('[data-testid="receive-solana-address"]')?.textContent ?? "").length > 30, null, { timeout: 60_000 });
    expect(await tid(page, "receive-solana").textContent()).toContain("From Phantom, an exchange or any wallet");
    expect(await tid(page, "receive-solana").textContent()).toContain("It arrives as Public. Tap Make private to move it into your private balance.");
    expect(await tid(page, "receive-b2").textContent()).toContain("From another B2 wallet");
    expect(await tid(page, "receive-b2").textContent()).toContain("Instant and fully private. Other wallets do not recognise this address.");
    expect((await tid(page, "receive-solana-address").textContent())?.trim()).toBe(run.solana);
    expect((await tid(page, "receive-address").textContent())?.trim()).toBe(run.b2);
    await tid(page, "receive-solana-copy").click();
    expect(await clipboard(page)).toBe(run.solana);
    await tid(page, "receive-copy").click();
    expect(await clipboard(page)).toBe(run.b2);
    expect(await tid(page, "receive-qr").isVisible()).toBe(true);
    const same = await page.evaluate((expected) => {
      const probe = document.createElement("div");
      probe.innerHTML = expected;
      return probe.innerHTML === document.querySelector('[data-testid="receive-qr"]')!.innerHTML;
    }, qrSvg(run.solana));
    expect(same, "the QR code is the Solana address's").toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "fits 390 px").toBeLessThanOrEqual(390);
  });

  it("T3 Home has no chain panel; the link opens it in a sheet", async () => {
    const { page } = run;
    await tid(page, "nav-home").click();
    await loaded(page, "home");
    expect(await tid(page, "screen-home").textContent()).not.toContain("What the chain shows");
    expect(await tid(page, "chain-sheet").isVisible()).toBe(false);
    await tid(page, "home-chain-link").click();
    await tid(page, "chain-sheet").waitFor({ state: "visible", timeout: 5_000 });
    expect(await tid(page, "chain-sheet").textContent()).toContain("What the chain shows about you");
    await tid(page, "chain-close").click();
    await tid(page, "chain-sheet").waitFor({ state: "hidden", timeout: 5_000 });
  });

  it("T4 L1 UX wording: Make private and Withdraw replace shield/unshield; Send detects a Solana address and pre-fills Withdraw and Send privately; Home shows No activity yet and the 0.005 SOL reserve hint on Refresh", async () => {
    const { page } = run;
    expect((await page.locator("[data-home-activity-empty]").textContent())?.trim()).toBe("No activity yet.");

    // Make private and Withdraw screens match the navigation and contain no "shield"/"unshield" wording.
    await tid(page, "nav-shield").click();
    await loaded(page, "shield");
    expect((await page.locator('[data-testid="screen-shield"] .title').textContent())?.trim()).toBe("Make private");
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="shield-submit"]')!.disabled, null, { timeout: 120_000 });
    expect((await tid(page, "shield-submit").textContent())?.trim()).toBe("Make private");
    expect((await tid(page, "screen-shield").innerText()).toLowerCase()).not.toMatch(/\bun?shield/);

    await tid(page, "nav-unshield").click();
    await loaded(page, "unshield");
    expect((await page.locator('[data-testid="screen-unshield"] .title').textContent())?.trim()).toBe("Withdraw");
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="unshield-submit"]')!.disabled, null, { timeout: 120_000 });
    expect((await tid(page, "unshield-submit").textContent())?.trim()).toBe("Withdraw");
    expect((await tid(page, "screen-unshield").innerText()).toLowerCase()).not.toMatch(/\bun?shield/);

    // Wallet Send: pasting a normal Solana address shows "This is a Solana address." with "Send privately" and "Withdraw to it".
    const solanaDest = (await generateKeyPairSigner()).address;
    await tid(page, "nav-send").click();
    await loaded(page, "send");
    expect(await tid(page, "send-solana-detected").isHidden()).toBe(true);
    await tid(page, "send-to").fill(solanaDest);
    await tid(page, "send-solana-detected").waitFor({ state: "visible" });
    expect(await tid(page, "send-solana-detected").textContent()).toContain("This is a Solana address.");
    expect(await tid(page, "send-solana-detected").textContent()).toContain("visible on chain");
    await tid(page, "send-solana-withdraw").click();
    await loaded(page, "unshield");
    expect(await tid(page, "unshield-to").inputValue()).toBe(solanaDest);

    await tid(page, "nav-send").click();
    await loaded(page, "send");
    await tid(page, "send-to").fill(solanaDest);
    await tid(page, "send-solana-detected").waitFor({ state: "visible" });
    await tid(page, "send-solana-privately").click();
    await loaded(page, "send-privately");
    expect(await tid(page, "move-to").inputValue()).toBe(solanaDest);
    await tid(page, "move-open-wallet").click();
    await loaded(page, "home");

    // Fresh profile: entry screen shows "Import wallet" with "Private key or recovery phrase"; funding 0.003 SOL + Refresh shows the 0.005 SOL fee reserve hint.
    const fresh = await run.browser.newContext({ viewport: { width: 390, height: 844 } });
    const freshPage = await fresh.newPage();
    await freshPage.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await loaded(freshPage, "onboarding");
    expect((await tid(freshPage, "onboarding-restore").textContent())?.trim()).toBe("Import wallet");
    expect(await tid(freshPage, "onboarding-import-hint").isVisible()).toBe(true);
    expect((await tid(freshPage, "onboarding-import-hint").textContent())?.trim()).toBe("Private key or recovery phrase");
    await tid(freshPage, "onboarding-create").click();
    await loaded(freshPage, "save-key");
    await tid(freshPage, "savekey-skip").click();
    await loaded(freshPage, "home");
    await freshPage.waitForFunction(() => (document.querySelector('[data-testid="public-address"]')?.textContent ?? "").length > 30, null, { timeout: 120_000 });
    const freshSolana = ((await tid(freshPage, "public-address").textContent()) ?? "").trim();
    await airdrop(freshSolana, 3_000_000);
    await tid(freshPage, "home-sync").click();
    await tid(freshPage, "home-public-reserve").waitFor({ state: "visible", timeout: 60_000 });
    expect((await tid(freshPage, "home-public-reserve").textContent())?.trim()).toBe("Keep at least 0.005 SOL for fees");
    expect(await tid(freshPage, "home-shield-public").isHidden()).toBe(true);
    await fresh.close();
  });
});
