// Milestone H1: "/how-it-works" page in the web app, headless Chromium, localnet.

import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "h1-web");
const PORT = 5188;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ENTRY_PORT = 9821;
const EXIT_PORT = 9822;
const ENTRY_MM = `http://127.0.0.1:${ENTRY_PORT}`;
const EXIT_MM = `http://127.0.0.1:${EXIT_PORT}`;

const state = { entrySpreadBps: 7.5, exitSpreadBps: 12.5, protocolFeeBps: 50 };

function configServer(port: number, role: "entry" | "exit"): Promise<Server> {
  const server = createServer((req, res) => {
    const headers = {
      "access-control-allow-origin": ORIGIN,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "cross-origin-resource-policy": "cross-origin",
      "content-type": "application/json",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers).end();
      return;
    }
    if (req.url === "/config") {
      res
        .writeHead(200, headers)
        .end(
          JSON.stringify({
            role,
            spreadBps: role === "entry" ? state.entrySpreadBps : state.exitSpreadBps,
            minSpreadLamports: "100000",
            protocolFeeBps: state.protocolFeeBps,
            minMoveLamports: "10000000",
            maxMoveLamports: "1000000000",
            minPartPayoutLamports: "5000000",
            deadlines: { entryRefundSlots: "200", entryLateClaimSlots: "400", exitRefundSlots: "80" },
          }),
        );
      return;
    }
    res.writeHead(404, headers).end("{}");
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

const run = {
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  mms: [] as Server[],
  dist: join(WORK, "dist"),
};

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const loaded = (page: Page, screen: string) => tid(page, `screen-${screen}`).waitFor({ state: "visible", timeout: 60_000 });

beforeAll(async () => {
  await rm(WORK, { recursive: true, force: true });
  await mkdir(WORK, { recursive: true });
  run.mms = [await configServer(ENTRY_PORT, "entry"), await configServer(EXIT_PORT, "exit")];
  const built = spawnSync("node", [join(APP, "scripts", "build.ts"), "--out", run.dist, "--relay", "http://127.0.0.1:8798", "--entry-mm", ENTRY_MM, "--exit-mm", EXIT_MM], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (built.status !== 0) throw new Error("build:web failed");
  run.server = await serveApp(run.dist, { port: PORT });
  run.browser = await chromium.launch();
}, 600_000);

afterAll(async () => {
  await run.browser?.close();
  await run.server?.close();
  for (const server of run.mms) await new Promise((resolve) => server.close(resolve));
});

describe("H1: How it works page", () => {
  it("T1 + T2 /how-it-works renders all eleven sections and four diagrams, requests only the site and both market makers' /config, and every link to and from it navigates", async () => {
    const context = await run.browser.newContext({ viewport: { width: 1100, height: 860 } });
    const requests: string[] = [];
    context.on("request", (req) => requests.push(req.url()));
    const page = await context.newPage();

    await page.goto(`${ORIGIN}/how-it-works`, { waitUntil: "domcontentloaded" });
    await loaded(page, "how-it-works");
    await page.waitForFunction(() => (document.querySelector('[data-testid="how-fees"]')?.textContent ?? "").includes("%"), null, { timeout: 30_000 });
    await page.waitForTimeout(300);

    // T2: requests go only to the site and the two market makers' /config; no RPC, relay or external host.
    const allowedExact = new Set([`${ENTRY_MM}/config`, `${EXIT_MM}/config`]);
    const disallowed = requests.filter((url) => new URL(url).origin !== ORIGIN && !allowedExact.has(url));
    expect(disallowed, `unexpected requests: ${JSON.stringify(disallowed)}`).toEqual([]);
    expect(requests.includes(`${ENTRY_MM}/config`)).toBe(true);
    expect(requests.includes(`${EXIT_MM}/config`)).toBe(true);

    // T1: all 11 sections and 4 inline SVG diagrams render with expected titles and content.
    expect(await page.locator('[data-testid="screen-how-it-works"] [data-how-section]').count()).toBe(11);
    for (const id of ["how-diagram-a", "how-diagram-b", "how-diagram-c", "how-diagram-d"]) {
      expect(await tid(page, id).locator("svg").isVisible(), id).toBe(true);
    }
    const text = (await tid(page, "screen-how-it-works").innerText()) ?? "";
    for (const heading of [
      "How B2 works",
      "A normal transfer shows everything",
      "Send privately, in three steps",
      "What anyone can see, and what they cannot",
      "Time is what buys privacy",
      "Nobody holds your money",
      "A wallet with a private balance",
      "Who learns what",
      "What B2 does not do",
      "Fees",
      "Questions? The technical paper explains the cryptography in full.",
    ]) {
      expect(text).toContain(heading);
    }
    expect(await tid(page, "how-diagram-a").textContent()).toContain("3 SOL · visible to everyone, forever");
    expect(await tid(page, "how-diagram-b").textContent()).toContain("amounts and owners hidden");
    expect(await tid(page, "how-diagram-d").textContent()).toContain("refunded automatically");

    // Top "Send privately" button navigates to Send privately; top "How it works" link navigates back.
    await tid(page, "how-top-send").click();
    await loaded(page, "send-privately");
    expect(new URL(page.url()).pathname).toBe("/");

    await tid(page, "sp-how-it-works").click();
    await loaded(page, "how-it-works");
    expect(new URL(page.url()).pathname).toBe("/how-it-works");

    // Bottom "Send privately" button navigates to Send privately; each privacy option popover's "Full explanation" navigates to /how-it-works.
    await tid(page, "how-bottom-send").click();
    await loaded(page, "send-privately");
    for (const level of ["fast", "standard", "maximum"] as const) {
      await tid(page, `move-info-${level}`).hover();
      await tid(page, `move-pop-${level}`).waitFor({ state: "visible" });
      expect((await tid(page, `move-pop-${level}-how`).textContent())?.trim()).toBe("Full explanation");
      await tid(page, `move-pop-${level}-how`).click();
      await loaded(page, "how-it-works");
      expect(new URL(page.url()).pathname).toBe("/how-it-works");
      await tid(page, "how-top-send").click();
      await loaded(page, "send-privately");
    }

    // Bottom "Open wallet" button navigates to wallet onboarding; creating a wallet shows "How it works" in wallet nav, which opens /how-it-works.
    await tid(page, "sp-how-it-works").click();
    await loaded(page, "how-it-works");
    await tid(page, "how-open-wallet").click();
    await loaded(page, "onboarding");
    await tid(page, "onboarding-create").click();
    await loaded(page, "save-key");
    await tid(page, "savekey-skip").click();
    await loaded(page, "home");
    expect(await tid(page, "nav-how").isVisible()).toBe(true);
    await tid(page, "nav-how").click();
    await loaded(page, "how-it-works");
    expect(new URL(page.url()).pathname).toBe("/how-it-works");

    await context.close();
  });

  it("T3 fee numbers follow /config and fall back cleanly when /config is blocked", async () => {
    state.protocolFeeBps = 50; // 0.5%
    state.entrySpreadBps = 7.5; // 0.075%
    state.exitSpreadBps = 12.5; // 0.125% -> mm 0.2%, total 0.7%

    const context = await run.browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/how-it-works`, { waitUntil: "domcontentloaded" });
    await loaded(page, "how-it-works");
    await page.waitForFunction(() => (document.querySelector('[data-testid="how-fees"]')?.textContent ?? "").includes("%"), null, { timeout: 30_000 });
    expect((await tid(page, "how-fees").textContent())?.trim()).toBe(
      "0.7% per private transfer: 0.5% protocol fee and 0.2% market maker spread. Small transfers pay a minimum per part. Network fees are included. Transfers between B2 addresses are free. Withdrawing from a B2 wallet to a public address costs 0.5%.",
    );

    // Block /config: fallback sentence appears without numbers.
    await context.route("**/config", (route) => route.abort());
    const blockedPage = await context.newPage();
    await blockedPage.goto(`${ORIGIN}/how-it-works`, { waitUntil: "domcontentloaded" });
    await loaded(blockedPage, "how-it-works");
    await blockedPage.waitForTimeout(500);
    expect((await tid(blockedPage, "how-fees").textContent())?.trim()).toBe("Fees are shown before you confirm.");
    await context.close();
  });

  it("T4 fits 390 px without horizontal scroll and runs no animation or transition under prefers-reduced-motion", async () => {
    const context = await run.browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/how-it-works`, { waitUntil: "domcontentloaded" });
    await loaded(page, "how-it-works");
    await page.waitForTimeout(300);

    expect(await page.evaluate(() => document.documentElement.scrollWidth), "fits 390 px").toBeLessThanOrEqual(390);
    const moving = await page.evaluate(() => {
      const found: string[] = [];
      for (const animation of document.getAnimations()) found.push(`animation ${animation.constructor.name}`);
      for (const node of document.querySelectorAll("*")) {
        for (const pseudo of [null, "::before", "::after"]) {
          const style = getComputedStyle(node, pseudo);
          if (style.transitionDuration.split(",").some((part) => Number.parseFloat(part) !== 0)) found.push(`transition ${node.tagName}${pseudo ?? ""}`);
          if (style.animationName !== "none") found.push(`keyframes ${node.tagName}${pseudo ?? ""} ${style.animationName}`);
        }
      }
      return found;
    });
    expect(moving).toEqual([]);
    await context.close();
  });
});
