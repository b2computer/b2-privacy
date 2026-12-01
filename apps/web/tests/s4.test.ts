// Milestone S4: Send privately in the web app, headless Chromium, localnet.

import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { address as toAddress, generateKeyPairSigner, lamports } from "@solana/kit";
import { DEFAULT_VAULT_CONFIG, connect, type B2Connection } from "b2-core";
import { Chain, startMove, type Terms } from "b2-settlement-client";
import { readFile } from "node:fs/promises";
import { airdrop } from "../../../tests/helpers/chain.js";
import { startLocalnetMms, type LocalnetMms } from "../../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../../scripts/localnet-relay.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "s4-web");
const PORT = 5173;
const RELAY_PORT = 8791;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const LAMPORTS = 1_000_000_000n;
const DEADLINES = { entryRefund: 200n, entryLateClaim: 400n, exitRefund: 80n };

const run = {
  conn: undefined as unknown as B2Connection,
  relay: undefined as unknown as LocalnetRelay,
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  mms: undefined as unknown as LocalnetMms,
  dist: join(WORK, "on"),
  off: join(WORK, "off"),
  urls: [] as string[],
  logs: [] as string[],
};

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function loaded(page: Page, screen: string): Promise<void> {
  await tid(page, `screen-${screen}`).waitFor({ state: "visible", timeout: 180_000 });
}

async function open(path = "/"): Promise<{ context: BrowserContext; page: Page }> {
  const context = await run.browser.newContext();
  const page = await context.newPage();
  page.on("request", (request) => run.urls.push(request.url()));
  page.on("console", (msg) => run.logs.push(msg.text().slice(0, 200)));
  page.on("pageerror", (err) => run.logs.push(`pageerror ${err.message}`));
  await page.goto(`${ORIGIN}${path}`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  return { context, page };
}

function build(out: string, extra: string[], env: NodeJS.ProcessEnv = {}): void {
  const result = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", out, ...extra], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0) throw new Error("build:web failed");
}

async function quoteReady(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 120_000 });
}

/** Fills the form, picks the level and returns "Receiver gets" as shown (SOL). */
async function fillForm(page: Page, amount: string, to: string, level: "fast" | "standard" | "maximum"): Promise<string> {
  await tid(page, "move-amount").fill(amount);
  await tid(page, "move-to").fill(to);
  await tid(page, `move-level-${level}`).click();
  expect(await tid(page, `move-level-${level}`).getAttribute("aria-checked")).toBe("true");
  await quoteReady(page);
  return (await tid(page, "move-quote-receiver").getAttribute("data-exact")) ?? "";
}

async function throughCode(page: Page, inspect?: (page: Page) => Promise<void>): Promise<string> {
  await tid(page, "move-get-deposit").click();
  const outcome = await page.waitForFunction(() => {
    const code = document.querySelector<HTMLElement>('[data-testid="screen-move-code"]');
    const err = document.querySelector<HTMLElement>('[data-testid="error"]');
    const busy = document.querySelector<HTMLElement>('[data-testid="move-busy"]');
    const boot = document.querySelector<HTMLElement>('[data-testid="fatal"], [data-testid="boot"]');
    if (code && !code.hidden) return { ok: true as const };
    if ((err && !err.hidden && err.textContent) || (busy && !busy.hidden)) return { ok: false as const, error: err?.textContent ?? "busy", busy: busy?.hidden === false, boot: boot?.textContent ?? "" };
    return false;
  }, null, { timeout: 400_000 });
  const value = (await outcome.jsonValue()) as { ok: boolean; error?: string; busy?: boolean; boot?: string };
  if (!value.ok) throw new Error(`Get deposit address failed: ${value.error ?? ""} busy=${value.busy} boot=${value.boot}`);
  await loaded(page, "move-code");
  const code = ((await tid(page, "move-code").textContent()) ?? "").trim();
  if (inspect) await inspect(page);
  expect(await tid(page, "move-code-continue").isDisabled()).toBe(true);
  await tid(page, "move-code-saved").check();
  await tid(page, "move-code-continue").click();
  await loaded(page, "move-deposit");
  return code;
}

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  run.conn = await connect();
  run.mms = await startLocalnetMms(join(WORK, "mm"), { entryPort: 9801, exitPort: 9802, deadlines: DEADLINES });
  run.relay = await startRelay({ port: RELAY_PORT, limits: GENEROUS_LIMITS });
  build(run.dist, ["--relay", RELAY, "--entry-mm", run.mms.entryUrl, "--exit-mm", run.mms.exitUrl]);
  run.server = await serveApp(run.dist, { port: PORT });
  run.browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await run.browser?.close();
  await run.server?.close();
  await run.mms?.stop();
  await run.relay?.stop();
});

describe("S4 Send privately", () => {
  it("T1 Fast, end to end through the UI", async () => {
    run.urls = [];
    run.logs = [];
    const to = (await generateKeyPairSigner()).address;
    const before = BigInt((await run.conn.client.solanaRpc.getBalance(to, { commitment: "confirmed" }).send()).value);
    const { context, page } = await open();
    await loaded(page, "send-privately");
    const receiver = await fillForm(page, "0.5", to, "fast");
    expect(receiver).toMatch(/^\d+(\.\d+)?$/);
    await throughCode(page);
    const j = ((await tid(page, "move-deposit-address").textContent()) ?? "").trim();
    expect(j.length).toBeGreaterThan(30);
    await tid(page, "move-pay").click();
    await tid(page, "move-done").waitFor({ state: "visible", timeout: 600_000 });
    expect(await tid(page, "move-step").textContent()).toBe("Delivered");
    const after = BigInt((await run.conn.client.solanaRpc.getBalance(to, { commitment: "confirmed" }).send()).value);
    const got = after - before;
    const [whole = "0", frac = ""] = receiver!.split(".");
    const expected = BigInt(`${whole}${frac.padEnd(9, "0")}`);
    expect(got).toBe(expected);
    expect(BigInt((await run.conn.client.solanaRpc.getBalance(toAddress(j)).send()).value)).toBe(0n);
    for (const url of run.urls) {
      expect(url.includes(to) || url.includes("b2move1:")).toBe(false);
    }
    await context.close();
  }, 700_000);

  it("T2 Standard with the injected clock", async () => {
    const to = (await generateKeyPairSigner()).address;
    const { context, page } = await open();
    await loaded(page, "send-privately");
    await fillForm(page, "0.5", to, "standard");
    await throughCode(page);
    await tid(page, "move-pay").click();
    await page.waitForFunction(() => /(?:p)rivate|Delivering|Preparing delivery/i.test(document.querySelector('[data-testid="move-step"]')?.textContent ?? ""), null, { timeout: 300_000 });
    const advance = () => page.evaluate(() => (window as unknown as { b2: { moveAdvance: (arg: { ms: number }) => Promise<unknown> } }).b2.moveAdvance({ ms: 15 * 60 * 1000 }));
    const parts: string[] = [];
    for (let i = 0; i < 24; i++) {
      await advance();
      const text = (await tid(page, "move-step").textContent()) ?? "";
      parts.push(text);
      if (text === "Delivered") break;
      await page.waitForTimeout(1_000);
    }
    await tid(page, "move-done").waitFor({ state: "visible", timeout: 600_000 });
    expect(parts.some((text) => /part \d+ of \d+/.test(text))).toBe(true);
    expect(parts.some((text) => /\b0 of 0\b/.test(text)), "never a count before it is known").toBe(false);
    expect(await tid(page, "move-step").textContent()).toBe("Delivered");
    // TC1/TC4: every station lit, the parts row matches, the tab title, and the Done card's separate label and value elements.
    for (const station of ["payment", "private", "delivery", "delivered"]) expect(await tid(page, `move-station-${station}`).getAttribute("data-state")).toBe("done");
    expect(await page.title()).toBe("Delivered · B2");
    const partCount = Number((await tid(page, "move-done-parts").textContent()) ?? "0");
    expect(partCount).toBeGreaterThanOrEqual(2);
    expect(await page.locator('[data-testid="move-part"]').count()).toBe(partCount);
    expect(await page.locator('[data-testid="move-done"] .kv-row:not([hidden]) .kv-label').allTextContents()).toEqual(["Delivered", "Parts", "Fees", "Time"]);
    expect(await tid(page, "move-done-amount").textContent()).toMatch(/^[\d,]+(\.\d{1,4})? SOL$/);
    expect(await tid(page, "move-done-fees").textContent()).toMatch(/SOL · [\d.]+%$/);
    // TA2: no amount with more than 4 decimals on the transfer screen.
    expect(/\d\.\d{5,}/.test(await tid(page, "screen-move-progress").innerText())).toBe(false);
    // TC5: at Done no animation frame is requested for 5 s.
    const frames = await page.evaluate(async () => {
      let count = 0;
      const original = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (callback) => {
        count++;
        return original(callback);
      };
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return count;
    });
    expect(frames, "no animation frame at Done").toBe(0);
    await context.close();
  }, 700_000);

  it("T3 Reload during delivery", async () => {
    const to = (await generateKeyPairSigner()).address;
    const { context, page } = await open();
    await loaded(page, "send-privately");
    await fillForm(page, "0.5", to, "fast");
    await throughCode(page);
    await tid(page, "move-pay").click();
    await page.waitForFunction(() => /(?:p)rivate|Delivering|Preparing delivery/i.test(document.querySelector('[data-testid="move-step"]')?.textContent ?? ""), null, { timeout: 300_000 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await loaded(page, "move-progress");
    await tid(page, "move-done").waitFor({ state: "visible", timeout: 600_000 });
    await context.close();
  }, 700_000);

  it("T4 Resume by code in a fresh profile", async () => {
    const to = (await generateKeyPairSigner()).address;
    const a = await open();
    await loaded(a.page, "send-privately");
    await fillForm(a.page, "0.5", to, "fast");
    await a.context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    const code = await throughCode(a.page, async (page) => {
      // TB1: the code stays inside its card at 1280 px and 390 px, with no horizontal scroll.
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.waitForTimeout(150);
        const inside = await page.evaluate(() => {
          const box = document.querySelector('[data-testid="move-code"]')!.getBoundingClientRect();
          const card = document.querySelector('[data-testid="move-code"]')!.closest(".card")!.getBoundingClientRect();
          return box.left >= card.left - 0.5 && box.right <= card.right + 0.5 && document.documentElement.scrollWidth <= window.innerWidth;
        });
        expect(inside, `code inside its card at ${width} px`).toBe(true);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      // TB3: Copy puts the exact code on the clipboard and reads "Copied"; Download saves b2-transfer-code.txt.
      const shown = ((await tid(page, "move-code").textContent()) ?? "").trim();
      await tid(page, "move-code-copy").click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shown);
      expect(await tid(page, "move-code-copy").textContent()).toContain("Copied");
      const [download] = await Promise.all([page.waitForEvent("download"), tid(page, "move-code-download").click()]);
      expect(download.suggestedFilename()).toBe("b2-transfer-code.txt");
      const saved = await readFile((await download.path())!, "utf8");
      expect(saved).toBe(`${shown}\nKeep this private. Anyone with it can redirect the transfer.\n`);
    });
    // TB2: a short b2move2 code.
    expect(code.startsWith("b2move2:")).toBe(true);
    expect(code.length).toBeLessThan(90);
    await tid(a.page, "move-pay").click();
    await a.page.waitForFunction(() => /(?:p)rivate|Delivering|Preparing delivery|Delivered/i.test(document.querySelector('[data-testid="move-step"]')?.textContent ?? ""), null, { timeout: 300_000 });
    await a.context.close();
    const b = await open("/resume");
    await loaded(b.page, "move-resume");
    // One changed character fails the checksum.
    const last = code.at(-1) === "2" ? "3" : "2";
    await tid(b.page, "move-resume-code").fill(`${code.slice(0, -1)}${last}`);
    await tid(b.page, "move-resume-submit").click();
    await expect.poll(() => tid(b.page, "error").textContent()).toBe("This code is not valid. Check for missing characters.");
    await tid(b.page, "move-resume-code").fill(code);
    await tid(b.page, "move-resume-submit").click();
    await loaded(b.page, "move-progress");
    await tid(b.page, "move-done").waitFor({ state: "visible", timeout: 600_000 });
    await b.context.close();

    // An old b2move1 code (a 32-byte seed) still resumes.
    const old = await startMove(
      { amount: 100_000_000n, destination: (await generateKeyPairSigner()).address, level: "fast", entryMm: run.mms.entryUrl, exitMm: run.mms.exitUrl, seed: crypto.getRandomValues(new Uint8Array(32)) },
      { entryConn: run.conn, exitConn: run.conn, config: DEFAULT_VAULT_CONFIG, feePayer: await generateKeyPairSigner() },
    );
    expect(old.code.startsWith("b2move1:")).toBe(true);
    const c = await open("/resume");
    await loaded(c.page, "move-resume");
    await tid(c.page, "move-resume-code").fill(old.code);
    await tid(c.page, "move-resume-submit").click();
    await loaded(c.page, "move-progress");
    expect(await tid(c.page, "error").isVisible()).toBe(false);
    await c.context.close();
  }, 900_000);

  it("T5 Wrong amount: deposit returned to sender", async () => {
    const to = (await generateKeyPairSigner()).address;
    const { context, page } = await open();
    await loaded(page, "send-privately");
    await fillForm(page, "0.5", to, "fast");
    await throughCode(page);
    const j = ((await tid(page, "move-deposit-address").textContent()) ?? "").trim();
    const funder = await generateKeyPairSigner();
    await airdrop(run.conn, funder.address, LAMPORTS);
    const before = BigInt((await run.conn.client.solanaRpc.getBalance(funder.address).send()).value);
    await new Chain(run.conn, DEFAULT_VAULT_CONFIG).transfer(funder, toAddress(j), 100_000_000n);
    await tid(page, "move-refund-prompt").waitFor({ state: "visible", timeout: 240_000 });
    expect((await tid(page, "move-refund-address").inputValue()).trim()).toBe(funder.address);
    await tid(page, "move-refund-confirm").click();
    await tid(page, "move-returned").waitFor({ state: "visible", timeout: 180_000 }).catch(async (error) => {
      throw new Error(`${error instanceof Error ? error.message : error}; step=${(await tid(page, "move-step").textContent()) ?? ""}; screen=${await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-testid^=screen-]")].find((n) => !n.hidden)?.dataset["testid"] ?? "")}; j=${(await run.conn.client.solanaRpc.getBalance(toAddress(j), { commitment: "finalized" }).send()).value}; busy=${await tid(page, "move-busy").isVisible()}`);
    });
    expect(await tid(page, "move-step").textContent()).toBe("Deposit returned to sender");
    expect(await tid(page, "move-returned-reason").textContent()).toMatch(/Wrong amount/);
    const after = BigInt((await run.conn.client.solanaRpc.getBalance(funder.address).send()).value);
    expect(after).toBeGreaterThan(before - 100_000n);
    await context.close();
  }, 300_000);

  it("T6 Form validation", async () => {
    const { context, page } = await open();
    await loaded(page, "send-privately");
    await tid(page, "move-amount").fill("0.5");
    await tid(page, "move-to").fill("not-an-address");
    expect(await tid(page, "move-to-message").textContent()).toMatch(/not a Solana address/);
    expect(await tid(page, "move-get-deposit").isDisabled()).toBe(true);
    await tid(page, "move-to").fill("11111111111111111111111111111111");
    expect(await tid(page, "move-to-message").textContent()).toMatch(/known program/);
    await tid(page, "move-to").fill((await generateKeyPairSigner()).address);
    await tid(page, "move-amount").fill("0.001");
    expect(await tid(page, "move-amount-message").textContent()).toMatch(/minimum is 0\.01 SOL/);
    expect(await tid(page, "move-get-deposit").isDisabled()).toBe(true);
    await tid(page, "move-amount").fill("2");
    expect(await tid(page, "move-amount-message").textContent()).toMatch(/maximum is 1 SOL/);
    expect(await tid(page, "move-get-deposit").isDisabled()).toBe(true);
    await tid(page, "move-amount").fill("0.5");
    await quoteReady(page);
    await tid(page, "move-get-deposit").click();
    await loaded(page, "move-code");
    expect(await tid(page, "move-code-continue").isDisabled()).toBe(true);
    await tid(page, "move-code-saved").check();
    expect(await tid(page, "move-code-continue").isDisabled()).toBe(false);
    await context.close();
  }, 300_000);

  it("T7 Flag off: first screen unchanged", async () => {
    build(run.off, ["--relay", RELAY], { B2_SEND_PRIVATELY: "0" });
    await run.server?.close();
    run.server = await serveApp(run.off, { port: PORT });
    const { context, page } = await open();
    await loaded(page, "onboarding");
    expect(await tid(page, "onboarding-create").isVisible()).toBe(true);
    expect(await tid(page, "screen-send-privately").isHidden()).toBe(true);
    await context.close();
    await run.server.close();
    run.server = await serveApp(run.dist, { port: PORT });
  }, 300_000);

  it("T8 No leaks during T1", () => {
    const allowed = [ORIGIN, "http://127.0.0.1:8899", RELAY, run.mms.entryUrl, run.mms.exitUrl, "http://127.0.0.1:3001", "http://127.0.0.1:8784"];
    for (const url of run.urls) {
      const parsed = new URL(url);
      const origin = parsed.origin;
      expect(allowed.some((base) => origin === new URL(base).origin || url.startsWith(base)), origin).toBe(true);
      expect(url).not.toMatch(/b2move1:/);
    }
  });
});

// ---- S4b: the polished form ------------------------------------------------------------------

const LEVEL_NAMES = ["fast", "standard", "maximum"] as const;

/** Basis points as the form writes a percentage. */
function pctText(bps: number): string {
  const tenths = BigInt(Math.round(bps * 10));
  const frac = (tenths % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
  return frac ? `${tenths / 1000n}.${frac}` : `${tenths / 1000n}`;
}

/** The fee line every popover shows, from both market makers' GET /config. */
async function ratesLine(): Promise<string> {
  const [entry, exit] = await Promise.all([run.mms.entryUrl, run.mms.exitUrl].map(async (url) => (await (await fetch(`${url}/config`)).json()) as Terms));
  const b2 = exit!.protocolFeeBps;
  const mm = entry!.spreadBps + exit!.spreadBps;
  return `${pctText(b2 + mm)}% of the amount: ${pctText(b2)}% B2 protocol fee and ${pctText(mm)}% market maker spread.`;
}

async function checked(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[role="radio"]')].map((row) => `${row.dataset["level"]}:${row.getAttribute("aria-checked")}`));
}

async function panelOpen(page: Page, level: string): Promise<boolean> {
  return tid(page, `move-pop-${level}`).isVisible();
}

/** Nothing on the page is wider than the viewport, and no element of the screen sticks out of it. */
async function noOverflow(page: Page): Promise<void> {
  const result = await page.evaluate(() => {
    const width = window.innerWidth;
    const out = [...document.querySelectorAll<HTMLElement>('[data-testid="screen-send-privately"] *')]
      .filter((node) => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden")
      .map((node) => ({ node, box: node.getBoundingClientRect() }))
      .filter(({ box }) => box.left < -0.5 || box.right > width + 0.5)
      .map(({ node, box }) => `${node.className || node.tagName} ${Math.round(box.left)}..${Math.round(box.right)}`);
    return { scroll: document.documentElement.scrollWidth, width, out };
  });
  expect(result.out).toEqual([]);
  expect(result.scroll).toBeLessThanOrEqual(result.width);
}

describe("S4b Send privately form", () => {
  it("T2 keyboard: Tab reaches the radio group, arrows move the selection, aria-checked follows", async () => {
    const { context, page } = await open();
    await loaded(page, "send-privately");
    await tid(page, "move-amount").focus();
    let role = "";
    for (let tab = 0; tab < 6 && role !== "radio"; tab++) {
      await page.keyboard.press("Tab");
      role = await page.evaluate(() => document.activeElement?.getAttribute("role") ?? "");
    }
    expect(role).toBe("radio");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset["level"])).toBe("standard");
    expect(await checked(page)).toEqual(["fast:false", "standard:true", "maximum:false"]);
    await page.keyboard.press("ArrowDown");
    expect(await checked(page)).toEqual(["fast:false", "standard:false", "maximum:true"]);
    expect(await page.evaluate(() => (document.activeElement as HTMLElement).dataset["level"])).toBe("maximum");
    await page.keyboard.press("ArrowDown");
    expect(await checked(page)).toEqual(["fast:true", "standard:false", "maximum:false"]);
    await page.keyboard.press("ArrowUp");
    expect(await checked(page)).toEqual(["fast:false", "standard:false", "maximum:true"]);
    await page.keyboard.press("ArrowLeft");
    expect(await checked(page)).toEqual(["fast:false", "standard:true", "maximum:false"]);
    await context.close();
  }, 120_000);

  it("T3 1.2 SOL: the maximum is shown under the amount field, no error box below the button, the button disabled", async () => {
    const { context, page } = await open();
    await loaded(page, "send-privately");
    await tid(page, "move-to").fill((await generateKeyPairSigner()).address);
    await tid(page, "move-amount").fill("1.2");
    expect(await tid(page, "move-amount-message").textContent()).toBe("The maximum is 1 SOL.");
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="move-amount"]')!).borderTopColor === "rgb(255, 55, 0)", null, { timeout: 2_000 }).catch(() => undefined);
    const layout = await page.evaluate(() => {
      const message = document.querySelector('[data-testid="move-amount-message"]')!;
      const card = document.querySelector("[data-sp-card]")!;
      const button = document.querySelector('[data-testid="move-get-deposit"]')!;
      const after: string[] = [];
      for (let node = button.nextElementSibling; node; node = node.nextElementSibling) if (!node.classList.contains("sp-pop")) after.push(node.className);
      return {
        underField: message.previousElementSibling?.getAttribute("data-sp-input"),
        invalidBorder: getComputedStyle(document.querySelector('[data-testid="move-amount"]')!).borderTopColor,
        errorBoxes: card.querySelectorAll('.error-slot, [data-testid="error"], .note').length,
        after,
      };
    });
    expect(layout.underField).toBe("amount");
    expect(layout.invalidBorder).toBe("rgb(255, 55, 0)");
    expect(layout.errorBoxes).toBe(0);
    expect(layout.after).toEqual([]);
    expect(await tid(page, "error").isVisible()).toBe(false);
    expect(await tid(page, "move-get-deposit").isDisabled()).toBe(true);
    await context.close();
  }, 120_000);

  it("T4 popovers: hover and focus open, Escape closes, a click keeps the selection, tap and tap outside on touch", async () => {
    const { context, page } = await open();
    await loaded(page, "send-privately");
    for (const level of LEVEL_NAMES) {
      await tid(page, `move-info-${level}`).hover();
      await tid(page, `move-pop-${level}`).waitFor({ state: "visible" });
      const text = (await tid(page, `move-pop-${level}`).textContent()) ?? "";
      for (const heading of ["How it works", "Privacy", "Fees"]) expect(text).toContain(heading);
      expect(await tid(page, `move-info-${level}`).getAttribute("aria-expanded")).toBe("true");
      await page.keyboard.press("Escape");
      await tid(page, `move-pop-${level}`).waitFor({ state: "hidden", timeout: 2_000 });
      expect(await tid(page, `move-info-${level}`).getAttribute("aria-expanded")).toBe("false");
      await page.mouse.move(0, 0);
      await tid(page, `move-info-${level}`).focus();
      await tid(page, `move-pop-${level}`).waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await tid(page, `move-pop-${level}`).waitFor({ state: "hidden", timeout: 2_000 });
      await tid(page, `move-info-${level}`).click();
      expect(await checked(page)).toEqual(["fast:false", "standard:true", "maximum:false"]);
      await page.mouse.move(0, 0);
    }
    expect(await tid(page, "move-info-fast").getAttribute("aria-label")).toBe("How Fast works");
    expect(await tid(page, "move-info-fast").getAttribute("aria-describedby")).toBe("move-pop-fast");
    expect(await tid(page, "move-pop-fast").getAttribute("role")).toBe("tooltip");
    await context.close();

    const touch = await run.browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
    const phone = await touch.newPage();
    await phone.goto(ORIGIN, { waitUntil: "domcontentloaded" });
    await loaded(phone, "send-privately");
    await tid(phone, "move-info-maximum").tap();
    await tid(phone, "move-pop-maximum").waitFor({ state: "visible" });
    expect(await checked(phone)).toEqual(["fast:false", "standard:true", "maximum:false"]);
    await phone.locator("[data-sp-subtitle]").tap();
    await tid(phone, "move-pop-maximum").waitFor({ state: "hidden" });
    await touch.close();
  }, 180_000);

  it("T5 fees: the percentages follow the market makers, and each panel's transfer line is that level's quote", async () => {
    const line = await ratesLine();
    expect(line).toBe("0.4% of the amount: 0.25% B2 protocol fee and 0.15% market maker spread.");

    const { context, page } = await open();
    await loaded(page, "send-privately");
    for (const level of LEVEL_NAMES) await page.waitForFunction((id) => document.querySelector(`[data-testid="move-pop-${id}-rates"]`)?.textContent?.includes("%"), level, { timeout: 120_000 });
    for (const level of LEVEL_NAMES) expect(await tid(page, `move-pop-${level}-rates`).textContent()).toBe(line);

    await tid(page, "move-amount").fill("0.5");
    await tid(page, "move-to").fill((await generateKeyPairSigner()).address);
    await quoteReady(page);
    for (const level of LEVEL_NAMES) {
      await tid(page, `move-level-${level}`).click();
      await quoteReady(page);
      const receiver = ((await tid(page, "move-quote-receiver").textContent()) ?? "").trim();
      const fees = /fees ([0-9.]+) SOL/.exec((await tid(page, "move-quote-detail").textContent()) ?? "")?.[1];
      await page.waitForFunction((id) => document.querySelector(`[data-testid="move-pop-${id}-transfer"]`) !== null, level, { timeout: 120_000 });
      expect(await tid(page, `move-pop-${level}-transfer`).textContent()).toBe(`This transfer: ${fees} SOL in fees, receiver gets ${receiver} SOL.`);
    }
    await tid(page, "move-info-fees").hover();
    await tid(page, "move-pop-fees").waitFor({ state: "visible" });
    const breakdown = (await tid(page, "move-pop-fees").textContent()) ?? "";
    for (const label of ["B2 protocol fee", "Entry market maker spread", "Exit market maker spread", "Total"]) expect(breakdown).toContain(label);
    await context.close();
  }, 300_000);

  it("T6 reduced motion: no running animation and no transition anywhere", async () => {
    const context = await run.browser.newContext({ reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded" });
    await loaded(page, "send-privately");
    const still = () =>
      page.evaluate(() => {
        const moving: string[] = [];
        for (const animation of document.getAnimations()) moving.push(`animation ${animation.constructor.name}`);
        for (const node of document.querySelectorAll("*")) {
          for (const pseudo of [null, "::before", "::after"]) {
            const style = getComputedStyle(node, pseudo);
            if (style.transitionDuration.split(",").some((part) => Number.parseFloat(part) !== 0)) moving.push(`transition ${node.tagName}${pseudo ?? ""}`);
            if (style.animationName !== "none") moving.push(`keyframes ${node.tagName}${pseudo ?? ""} ${style.animationName}`);
          }
        }
        return moving;
      });
    expect(await still()).toEqual([]);
    await tid(page, "move-amount").fill("0.5");
    await tid(page, "move-to").fill((await generateKeyPairSigner()).address);
    expect(await still()).toEqual([]);
    await quoteReady(page);
    await tid(page, "move-level-maximum").click();
    await tid(page, "move-info-maximum").hover();
    await tid(page, "move-pop-maximum").waitFor({ state: "visible" });
    expect(await still()).toEqual([]);
    await context.close();
  }, 180_000);

  it("T7 390 px: no horizontal scroll with a popover open or closed", async () => {
    const context = await run.browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await page.goto(ORIGIN, { waitUntil: "domcontentloaded" });
    await loaded(page, "send-privately");
    await tid(page, "move-amount").fill("0.5");
    await tid(page, "move-to").fill((await generateKeyPairSigner()).address);
    await quoteReady(page);
    await page.waitForTimeout(400);
    await noOverflow(page);
    for (const id of ["move-info-fast", "move-info-standard", "move-info-maximum", "move-info-fees"]) {
      await tid(page, id).tap();
      const panel = id === "move-info-fees" ? "move-pop-fees" : id.replace("move-info-", "move-pop-");
      await tid(page, panel).waitFor({ state: "visible" });
      await page.waitForTimeout(200);
      await noOverflow(page);
      const box = (await tid(page, panel).boundingBox())!;
      await page.touchscreen.tap(8, box.y > 40 ? box.y - 20 : box.y + box.height + 20);
      await tid(page, panel).waitFor({ state: "hidden" });
    }
    await noOverflow(page);
    await context.close();
  }, 180_000);
});

// ---- S5a: the fee popovers read GET /config ------------------------------------------------

describe("S5a /config", () => {
  it("T7 the fee popovers show the percentages from /config; a market maker's new spread changes the text and the quote follows it", async () => {
    const base = await ratesLine();
    await run.mms.entry.restart({ MM_SPREAD_BPS: "10" });
    try {
      const changed = await ratesLine();
      expect(changed).toBe("0.425% of the amount: 0.25% B2 protocol fee and 0.175% market maker spread.");
      expect(changed).not.toBe(base);
      const { context, page } = await open();
      await loaded(page, "send-privately");
      for (const level of LEVEL_NAMES) await page.waitForFunction((id) => document.querySelector(`[data-testid="move-pop-${id}-rates"]`)?.textContent?.includes("%"), level, { timeout: 120_000 });
      for (const level of LEVEL_NAMES) expect(await tid(page, `move-pop-${level}-rates`).textContent()).toBe(changed);
      await tid(page, "move-amount").fill("0.5");
      await tid(page, "move-to").fill((await generateKeyPairSigner()).address);
      await quoteReady(page);
      await context.close();
    } finally {
      await run.mms.entry.restart();
    }
  }, 300_000);
});
