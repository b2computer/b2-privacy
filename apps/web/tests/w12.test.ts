// Milestone W12 in the web app:
//   A  Add funds: external wallet payment -> spendable private balance in B2 wallet (and Advanced public shield path)
//   B  Pay a B2 address: sender with no wallet pays a b2: address; recipient syncs and spends it; recipient's public Solana address in no tx
//   C  An underfunded/unfunded entry-only transfer refunds after its deadline, to the shown address
//   D  Resume on a second device completes an entry-only transfer and keeps its claim signature (both b2: code resume and Add funds restore)
//   F  Send privately to a Solana address still completes as before
// (E is verified in apps/web/tests/unit/deposit-runner.test.ts.)

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { address as toAddress, generateKeyPairSigner, lamports, type Signature } from "@solana/kit";
import { B2Wallet, DEFAULT_VAULT_CONFIG, MemoryStateStore, connect, generateMnemonic, type B2Connection } from "b2-core";
import { Chain } from "b2-settlement-client";
import { startLocalnetMms, type LocalnetMms } from "../../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../../scripts/localnet-relay.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "w12-web");
const PORT = 5173;
const RELAY_PORT = 8795;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const SOL_1 = 1_000_000_000n;
// Realistic entry deadline (> 40 slots; short enough for refund test C to finish cleanly).
const DEADLINES = { entryRefund: 90n, entryLateClaim: 600n, exitRefund: 150n };

const run = {
  conn: undefined as unknown as B2Connection,
  relay: undefined as unknown as LocalnetRelay,
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  mms: undefined as unknown as LocalnetMms,
  dist: join(WORK, "dist"),
};

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

const lamportsOf = (text: string) => {
  const [whole = "0", fraction = ""] = text.trim().split(".");
  return BigInt(whole) * SOL_1 + BigInt(fraction.padEnd(9, "0"));
};

async function openProfile(profile: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 390, height: 900 } });
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
  return { context, page };
}

async function openWalletHome(page: Page): Promise<void> {
  await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
  await tid(page, "move-open-wallet").click();
}

async function synced(page: Page): Promise<void> {
  await tid(page, "screen-home").waitFor({ state: "visible", timeout: 180_000 });
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLElement>('[data-testid="sync-status"]')?.dataset["phase"] === "synced" &&
      document.querySelector<HTMLElement>('[data-testid="home-updating"]')?.hidden !== false &&
      document.querySelector('[data-testid="private-balance-SOL"]') !== null,
    null,
    { timeout: 300_000 },
  );
}

const privateSol = async (page: Page) => BigInt((await tid(page, "private-balance-SOL").textContent()) ?? "0");

async function untilBalance(page: Page, expected: bigint): Promise<void> {
  await page.waitForFunction((want) => document.querySelector('[data-testid="private-balance-SOL"]')?.textContent === want, expected.toString(), { timeout: 300_000 });
}

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  run.conn = await connect();
  run.mms = await startLocalnetMms(join(WORK, "mm"), { entryPort: 9807, exitPort: 9808, deadlines: DEADLINES, shield: 6n * SOL_1 });
  run.relay = await startRelay({ port: RELAY_PORT, limits: GENEROUS_LIMITS });
  const built = spawnSync(
    "node",
    [join(APP, "scripts", "build.ts"), "--out", run.dist, "--relay", RELAY, "--entry-mm", run.mms.entryUrl, "--exit-mm", run.mms.exitUrl],
    { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] },
  );
  if (built.status !== 0) throw new Error("build:web failed");
  run.server = await serveApp(run.dist, { port: PORT });
  run.browser = await chromium.launch();
}, 900_000);

afterAll(async () => {
  await run.browser?.close();
  await run.server?.close();
  await run.mms?.stop();
  await run.relay?.stop();
});

describe("W12: add funds and pay a B2 address from any wallet", () => {
  it("A + D (Add funds): external wallet payment ends as spendable private balance; Advanced exposes public shield; second device restore preserves deposit address and claim signature", async () => {
    const profileA = await mkdtemp(join(WORK, "a-"));
    const a = await openProfile(profileA);
    await openWalletHome(a.page);
    await tid(a.page, "screen-onboarding").waitFor({ state: "visible", timeout: 180_000 });
    await tid(a.page, "onboarding-create").click();
    await tid(a.page, "screen-save-key").waitFor({ state: "visible" });
    await tid(a.page, "savekey-tab-phrase").click();
    await tid(a.page, "savekey-reveal-phrase").click();
    await a.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="savekey-phrase"]')?.dataset["revealed"] === "true", null, { timeout: 60_000 });
    const phrase = ((await tid(a.page, "savekey-phrase").textContent()) ?? "").trim();
    await tid(a.page, "savekey-saved").check();
    await tid(a.page, "savekey-continue").click();
    await synced(a.page);

    // Open Add funds; verify Advanced tab keeps the public shield path available.
    await tid(a.page, "home-add-funds").click();
    await tid(a.page, "screen-add-funds").waitFor({ state: "visible" });
    await tid(a.page, "add-tab-public").click();
    await tid(a.page, "add-open-shield").waitFor({ state: "visible" });
    await tid(a.page, "add-tab-private").click();

    // Start deposit for 0.3 SOL and pay from an external wallet.
    await tid(a.page, "add-amount").fill("0.3");
    await a.page.waitForFunction(() => (document.querySelector('[data-testid="add-quote"]')?.textContent ?? "").startsWith("You get"), null, { timeout: 60_000 });
    const quoteMatch = /You get ([\d.]+) SOL private · fee ([\d.]+) SOL/.exec((await tid(a.page, "add-quote").textContent()) ?? "")!;
    const expectedPrivate = lamportsOf(quoteMatch[1]!);
    await tid(a.page, "add-start").click();
    await tid(a.page, "add-pay").waitFor({ state: "visible", timeout: 120_000 });
    const depositAddr = ((await tid(a.page, "add-address").textContent()) ?? "").trim();
    expect(depositAddr.length).toBeGreaterThan(30);

    const funder = await generateKeyPairSigner();
    await run.conn.client.confirmTransaction(await run.conn.client.solanaRpc.requestAirdrop(funder.address, lamports(SOL_1)).send());
    await new Chain(run.conn, DEFAULT_VAULT_CONFIG).transfer(funder, toAddress(depositAddr), 300_000_000n);

    await a.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="add-step-done"]')?.dataset["state"] === "done", null, { timeout: 300_000 });
    await tid(a.page, "nav-home").click();
    await untilBalance(a.page, expectedPrivate);

    // Spend from the deposited private balance to another B2 address to prove it is spendable.
    const receiver = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
    await tid(a.page, "nav-send").click();
    await tid(a.page, "screen-send").waitFor({ state: "visible" });
    await tid(a.page, "send-to").fill(await receiver.address());
    await tid(a.page, "send-asset").selectOption("SOL");
    await tid(a.page, "send-amount").fill("0.1");
    await tid(a.page, "send-amount").dispatchEvent("input");
    await a.page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="send-submit"]')!.disabled, null, { timeout: 300_000 });
    await tid(a.page, "send-submit").click();
    await a.page.waitForFunction(() => !document.querySelector<HTMLElement>('[data-done="send"]')!.hidden || !document.querySelector<HTMLElement>('[data-testid="error"]')!.hidden, null, { timeout: 600_000 });
    expect(await tid(a.page, "error").isVisible()).toBe(false);
    await receiver.syncAll();
    expect((await receiver.balances()).find((entry) => entry.asset === "SOL")?.amount).toBe(100_000_000n);
    receiver.destroy();

    // Start a second deposit (0.15 SOL) on device A, then restore the same wallet on device B and verify address + claimSignature!
    await tid(a.page, "nav-home").click();
    await tid(a.page, "home-add-funds").click();
    await tid(a.page, "add-amount").fill("0.15");
    await a.page.waitForFunction(() => (document.querySelector('[data-testid="add-quote"]')?.textContent ?? "").startsWith("You get"), null, { timeout: 60_000 });
    await tid(a.page, "add-start").click();
    await tid(a.page, "add-pay").waitFor({ state: "visible", timeout: 120_000 });
    const depositAddr2 = ((await tid(a.page, "add-address").textContent()) ?? "").trim();
    await a.context.close();

    const profileB = await mkdtemp(join(WORK, "b-"));
    const b = await openProfile(profileB);
    await openWalletHome(b.page);
    await tid(b.page, "screen-onboarding").waitFor({ state: "visible", timeout: 180_000 });
    await tid(b.page, "onboarding-restore").click();
    await tid(b.page, "import-secret").fill(phrase);
    await b.page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-testid="import-submit"]')!.disabled, null, { timeout: 60_000 });
    await tid(b.page, "import-submit").click();
    await synced(b.page);
    await tid(b.page, "home-deposit-card").waitFor({ state: "visible", timeout: 120_000 });

    // Device B must have the non-empty deposit address for deposit #1 AND the claim signature for deposit #0!
    const deadlineB = Date.now() + 120_000;
    let listedBefore: { index: number; address: string; signature?: string; step: string }[] = [];
    while (Date.now() < deadlineB) {
      listedBefore = await b.page.evaluate(async () => {
        const answer = await (window as unknown as { b2: { depositList(): Promise<{ ok: boolean; value: { index: number; address: string; signature?: string; step: string }[] }> } }).b2.depositList();
        return answer.value;
      });
      if (listedBefore.find((entry) => entry.index === 0)?.signature && listedBefore.find((entry) => entry.index === 1)?.address === depositAddr2) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const d0 = listedBefore.find((entry) => entry.index === 0);
    const d1 = listedBefore.find((entry) => entry.index === 1);
    expect(d0?.signature).toBeTruthy();
    expect(d1?.address).toBe(depositAddr2);

    // Pay deposit #1 externally; device B completes it and stores its claim signature!
    const funder2 = await generateKeyPairSigner();
    await run.conn.client.confirmTransaction(await run.conn.client.solanaRpc.requestAirdrop(funder2.address, lamports(SOL_1)).send());
    await new Chain(run.conn, DEFAULT_VAULT_CONFIG).transfer(funder2, toAddress(depositAddr2), 150_000_000n);
    await b.page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="home-deposit-card"]')?.hidden === true, null, { timeout: 300_000 });
    const listedAfter = await b.page.evaluate(async () => {
      const answer = await (window as unknown as { b2: { depositList(): Promise<{ ok: boolean; value: { index: number; address: string; signature?: string; step: string }[] }> } }).b2.depositList();
      return answer.value;
    });
    expect(listedAfter.find((entry) => entry.index === 1)?.signature).toBeTruthy();
    await b.context.close();
  }, 900_000);

  it("B: sender with no wallet pays a b2: address; recipient syncs and spends it; recipient's public Solana address appears in no tx", async () => {
    const recipient = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
    const recipientB2 = await recipient.address();
    const recipientSolana = recipient.mainAddress;

    const context = await run.browser.newContext();
    const page = await context.newPage();
    const mm2Requests: string[] = [];
    page.on("request", (req) => {
      if (req.url().startsWith(run.mms.exitUrl) && !req.url().endsWith("/config")) mm2Requests.push(`${req.method()} ${req.url()}`);
    });

    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    // Copy under destination field.
    expect(await tid(page, "move-to-message").textContent()).toContain("Solana address or B2 address");

    await tid(page, "move-amount").fill("0.2");
    await tid(page, "move-to").fill(recipientB2);
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 60_000 });

    // Strongest privacy copy shown when b2: address entered; entry-only fee shown (0.00015 SOL for 0.2 SOL).
    expect(await tid(page, "move-b2-note").textContent()).toContain("Strongest privacy: the recipient's address never appears on-chain.");
    const quotedReceiver = lamportsOf((await tid(page, "move-quote-receiver").getAttribute("data-exact")) ?? "0");
    expect(quotedReceiver).toBe(200_000_000n - 150_000n);

    await tid(page, "move-get-deposit").click();
    await tid(page, "screen-move-code").waitFor({ state: "visible", timeout: 300_000 });
    await tid(page, "move-code-saved").check();
    await tid(page, "move-code-continue").click();
    await tid(page, "screen-move-deposit").waitFor({ state: "visible", timeout: 180_000 });
    const j = ((await tid(page, "move-deposit-address").textContent()) ?? "").trim();

    const funder = await generateKeyPairSigner();
    await run.conn.client.confirmTransaction(await run.conn.client.solanaRpc.requestAirdrop(funder.address, lamports(SOL_1)).send());
    await new Chain(run.conn, DEFAULT_VAULT_CONFIG).transfer(funder, toAddress(j), 200_000_000n);

    await tid(page, "move-done").waitFor({ state: "visible", timeout: 300_000 });
    expect(await tid(page, "move-step").textContent()).toBe("Delivered");
    // No exit MM session/quote was contacted for a b2: transfer!
    expect(mm2Requests).toEqual([]);

    // Recipient syncs normally, sees exact quoted amount, and spends it!
    await recipient.syncAll();
    expect((await recipient.balances()).find((entry) => entry.asset === "SOL")?.amount).toBe(quotedReceiver);
    // Recipient's public Solana address appears in ZERO transactions!
    const pubSigs = await run.conn.client.solanaRpc.getSignaturesForAddress(recipientSolana, { commitment: "confirmed" }).send();
    expect(pubSigs).toEqual([]);

    // Recipient can spend the received note.
    const third = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
    await recipient.send({ to: await third.address(), asset: "SOL", amount: 50_000_000n, fee: { sponsor: funder } });
    await third.syncAll();
    expect((await third.balances()).find((entry) => entry.asset === "SOL")?.amount).toBe(50_000_000n);

    recipient.destroy();
    third.destroy();
    await context.close();
  }, 900_000);

  it("C: an underfunded entry-only transfer refunds after its deadline, to the shown address", async () => {
    const recipient = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
    const recipientB2 = await recipient.address();
    recipient.destroy();

    const context = await run.browser.newContext();
    const page = await context.newPage();
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "move-amount").fill("0.2");
    await tid(page, "move-to").fill(recipientB2);
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 60_000 });
    await tid(page, "move-get-deposit").click();
    await tid(page, "screen-move-code").waitFor({ state: "visible", timeout: 300_000 });
    await tid(page, "move-code-saved").check();
    await tid(page, "move-code-continue").click();
    await tid(page, "screen-move-deposit").waitFor({ state: "visible", timeout: 180_000 });
    const j = ((await tid(page, "move-deposit-address").textContent()) ?? "").trim();

    // Pay less than asked (0.05 SOL instead of 0.2 SOL) so MM1 refunds after T1.
    const funder = await generateKeyPairSigner();
    await run.conn.client.confirmTransaction(await run.conn.client.solanaRpc.requestAirdrop(funder.address, lamports(SOL_1)).send());
    await new Chain(run.conn, DEFAULT_VAULT_CONFIG).transfer(funder, toAddress(j), 50_000_000n);
    const afterSend = BigInt((await run.conn.client.solanaRpc.getBalance(funder.address, { commitment: "confirmed" }).send()).value);

    // Refund prompt shows funder's address; user confirms it without changing.
    await tid(page, "move-refund-prompt").waitFor({ state: "visible", timeout: 240_000 });
    expect((await tid(page, "move-refund-address").inputValue()).trim()).toBe(funder.address);
    await tid(page, "move-refund-confirm").click();
    await tid(page, "move-returned").waitFor({ state: "visible", timeout: 180_000 });
    expect(await tid(page, "move-step").textContent()).toBe("Deposit returned to sender");

    const afterRefund = BigInt((await run.conn.client.solanaRpc.getBalance(funder.address, { commitment: "confirmed" }).send()).value);
    expect(afterRefund - afterSend).toBe(50_000_000n - 5_000n);
    await context.close();
  }, 900_000);

  it("D (b2: transfer code): resume on a second device completes an entry-only transfer and keeps its claim signature", async () => {
    const recipient = await B2Wallet.open({ mnemonic: generateMnemonic(), connection: run.conn, store: new MemoryStateStore() });
    const recipientB2 = await recipient.address();

    // Device 1 starts the transfer, gets the code and deposit address, then closes.
    const ctx1 = await run.browser.newContext();
    const p1 = await ctx1.newPage();
    await p1.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(p1, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    await tid(p1, "move-amount").fill("0.2");
    await tid(p1, "move-to").fill(recipientB2);
    await p1.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 60_000 });
    await tid(p1, "move-get-deposit").click();
    await tid(p1, "screen-move-code").waitFor({ state: "visible", timeout: 300_000 });
    const code = ((await tid(p1, "move-code").textContent()) ?? "").trim();
    await tid(p1, "move-code-saved").check();
    await tid(p1, "move-code-continue").click();
    await tid(p1, "screen-move-deposit").waitFor({ state: "visible", timeout: 180_000 });
    const j = ((await tid(p1, "move-deposit-address").textContent()) ?? "").trim();
    await ctx1.close();

    // External wallet pays J while no device is open.
    const funder = await generateKeyPairSigner();
    await run.conn.client.confirmTransaction(await run.conn.client.solanaRpc.requestAirdrop(funder.address, lamports(SOL_1)).send());
    await new Chain(run.conn, DEFAULT_VAULT_CONFIG).transfer(funder, toAddress(j), 200_000_000n);

    // Device 2 (fresh profile) resumes by transfer code, completes the claim, and keeps claimSignature.
    const ctx2 = await run.browser.newContext();
    const p2 = await ctx2.newPage();
    await p2.goto(`${ORIGIN}/resume`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(p2, "screen-move-resume").waitFor({ state: "visible", timeout: 180_000 });
    await tid(p2, "move-resume-code").fill(code);
    await tid(p2, "move-resume-submit").click();
    await tid(p2, "move-done").waitFor({ state: "visible", timeout: 300_000 });
    expect(await tid(p2, "move-step").textContent()).toBe("Delivered");

    const state = await p2.evaluate(async () => {
      const answer = await (window as unknown as { b2: { moveState(): Promise<{ ok: boolean; value: { claimSignature?: string } }> } }).b2.moveState();
      return answer.value;
    });
    expect(state.claimSignature).toBeTruthy();
    const tx = await run.conn.client.solanaRpc.getTransaction(state.claimSignature as Signature, { encoding: "json", maxSupportedTransactionVersion: 1 as never, commitment: "confirmed" }).send();
    expect(tx).not.toBeNull();

    await recipient.syncAll();
    expect((await recipient.balances()).find((entry) => entry.asset === "SOL")?.amount).toBe(200_000_000n - 150_000n);
    recipient.destroy();
    await ctx2.close();
  }, 900_000);

  it("F: Send privately to a Solana address still completes as before", async () => {
    const to = (await generateKeyPairSigner()).address;
    const context = await run.browser.newContext();
    const page = await context.newPage();
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "move-amount").fill("0.2");
    await tid(page, "move-to").fill(to);
    await tid(page, "move-level-fast").click();
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 60_000 });
    expect(await tid(page, "move-b2-note").isHidden()).toBe(true);
    expect(await tid(page, "move-levels").isVisible()).toBe(true);
    const quoted = lamportsOf((await tid(page, "move-quote-receiver").getAttribute("data-exact")) ?? "0");
    await tid(page, "move-get-deposit").click();
    await tid(page, "screen-move-code").waitFor({ state: "visible", timeout: 300_000 });
    await tid(page, "move-code-saved").check();
    await tid(page, "move-code-continue").click();
    await tid(page, "screen-move-deposit").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "move-pay").click();
    await tid(page, "move-done").waitFor({ state: "visible", timeout: 300_000 });
    expect(await tid(page, "move-step").textContent()).toBe("Delivered");
    expect(BigInt((await run.conn.client.solanaRpc.getBalance(to, { commitment: "confirmed" }).send()).value)).toBe(quoted);
    await context.close();
  }, 900_000);
});
