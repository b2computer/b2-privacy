// Milestone FIX1 in the web app: local preview quotes (A), exchange warning before deposit, 7-day transfer code notice,
// and entry refund address confirmation with editable address (F).

import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { address as toAddress, generateKeyPairSigner } from "@solana/kit";
import { DEFAULT_VAULT_CONFIG, connect, type B2Connection } from "b2-core";
import { Chain } from "b2-settlement-client";
import { airdrop } from "../../../tests/helpers/chain.js";
import { startLocalnetMms, type LocalnetMms } from "../../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../../scripts/localnet-relay.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "fix1-web");
const PORT = 5173;
const RELAY_PORT = 8791;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const LAMPORTS = 1_000_000_000n;
const DEADLINES = { entryRefund: 80n, entryLateClaim: 400n, exitRefund: 150n };

const run = {
  conn: undefined as unknown as B2Connection,
  relay: undefined as unknown as LocalnetRelay,
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  mms: undefined as unknown as LocalnetMms,
};

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  run.conn = await connect();
  run.mms = await startLocalnetMms(join(WORK, "mm"), { entryPort: 9801, exitPort: 9802, deadlines: DEADLINES });
  run.relay = await startRelay({ port: RELAY_PORT, limits: GENEROUS_LIMITS });
  const dist = join(WORK, "dist");
  const built = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", dist, "--relay", `http://127.0.0.1:${RELAY_PORT}`, "--entry-mm", run.mms.entryUrl, "--exit-mm", run.mms.exitUrl], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  if (built.status !== 0) throw new Error("build:web failed");
  run.server = await serveApp(dist, { port: PORT });
  run.browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await run.browser?.close();
  await run.server?.close();
  await run.mms?.stop();
  await run.relay?.stop();
});

describe("FIX1 web: local quotes and refund address confirmation", () => {
  it("A: typing an amount and destination sends no request to MM2 and no POST /quote to MM1; warning appears before deposit address", async () => {
    const context = await run.browser.newContext();
    const page = await context.newPage();
    const seen: { method: string; url: string }[] = [];
    page.on("request", (req) => seen.push({ method: req.method(), url: req.url() }));

    await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    // Wait until initial /config rates are loaded before typing.
    await page.waitForFunction(() => document.querySelector('[data-testid="move-pop-fast-rates"]')?.textContent?.includes("%"), null, { timeout: 120_000 });

    const beforeTyping = seen.length;
    const to = (await generateKeyPairSigner()).address;
    await tid(page, "move-amount").fill("0.5");
    await tid(page, "move-to").fill(to);
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 60_000 });
    for (const level of ["fast", "standard", "maximum"] as const) {
      await tid(page, `move-level-${level}`).click();
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 30_000 });
    }
    await page.waitForTimeout(500);

    const whileTyping = seen.slice(beforeTyping);
    expect(whileTyping.filter((req) => req.url.startsWith(run.mms.exitUrl)), "no request to MM2 while typing").toEqual([]);
    expect(whileTyping.filter((req) => req.url.startsWith(run.mms.entryUrl) && req.method === "POST" && new URL(req.url).pathname === "/quote"), "no POST /quote to MM1 while typing").toEqual([]);

    // Clicking "Get deposit address" shows the exchange/refund warning before the deposit address is shown.
    await tid(page, "move-level-fast").click();
    await tid(page, "move-get-deposit").click();
    await tid(page, "screen-move-code").waitFor({ state: "visible", timeout: 400_000 });
    expect(await tid(page, "move-exchange-warning").textContent()).toContain("Send from your own wallet, not from an exchange. If the transfer cannot complete, your SOL is returned to the address it came from.");
    await context.close();
  }, 600_000);

  it("F: entry refund shows the funding address first, accepts a changed refund address, and sends the SOL there; progress shows 7-day code note", async () => {
    const to = (await generateKeyPairSigner()).address;
    const context = await run.browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "move-amount").fill("0.5");
    await tid(page, "move-to").fill(to);
    await tid(page, "move-level-fast").click();
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 120_000 });
    await tid(page, "move-get-deposit").click();
    await tid(page, "screen-move-code").waitFor({ state: "visible", timeout: 400_000 });
    await tid(page, "move-code-saved").check();
    await tid(page, "move-code-continue").click();
    await tid(page, "screen-move-deposit").waitFor({ state: "visible", timeout: 180_000 });
    const j = ((await tid(page, "move-deposit-address").textContent()) ?? "").trim();

    // Send the wrong amount (0.1 SOL instead of 0.5 SOL) from funder so MM1 refunds after T1.
    const funder = await generateKeyPairSigner();
    const alternate = (await generateKeyPairSigner()).address;
    await airdrop(run.conn, funder.address, LAMPORTS);
    await new Chain(run.conn, DEFAULT_VAULT_CONFIG).transfer(funder, toAddress(j), 100_000_000n);
    const funderAfterSend = BigInt((await run.conn.client.solanaRpc.getBalance(funder.address, { commitment: "confirmed" }).send()).value);

    // Wait for the refund confirmation prompt on the progress screen.
    await tid(page, "move-refund-prompt").waitFor({ state: "visible", timeout: 240_000 });
    expect(await tid(page, "move-code-ttl").textContent()).toMatch(/7 days/);
    expect((await tid(page, "move-refund-address").inputValue()).trim()).toBe(funder.address);

    // Change the refund address to `alternate` and confirm.
    await tid(page, "move-refund-address").fill(alternate);
    await tid(page, "move-refund-confirm").click();
    await tid(page, "move-returned").waitFor({ state: "visible", timeout: 180_000 });
    expect(await tid(page, "move-step").textContent()).toBe("Deposit returned to sender");

    // `alternate` received the refunded 0.1 SOL (less 5,000 fee), and `funder` did not.
    const alternateBal = BigInt((await run.conn.client.solanaRpc.getBalance(alternate, { commitment: "confirmed" }).send()).value);
    expect(alternateBal).toBe(100_000_000n - 5_000n);
    const funderAfterRefund = BigInt((await run.conn.client.solanaRpc.getBalance(funder.address, { commitment: "confirmed" }).send()).value);
    expect(funderAfterRefund).toBe(funderAfterSend);
    await context.close();
  }, 600_000);
});
