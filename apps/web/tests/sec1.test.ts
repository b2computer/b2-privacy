// Milestone SEC1 G: a normal Fast move through the web app against market makers on their default deadlines
// (entry T1 +2,250 slots, T2 +216,000; exit T1 +4,500, T2 +216,000), which the client accepts.

import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { generateKeyPairSigner } from "@solana/kit";
import { connect, type B2Connection } from "b2-core";
import { startLocalnetMms, type LocalnetMms } from "../../../scripts/localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay, type LocalnetRelay } from "../../../scripts/localnet-relay.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "sec1-web");
const PORT = 5173;
const RELAY_PORT = 8791;
const ORIGIN = `http://127.0.0.1:${PORT}`;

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
  run.mms = await startLocalnetMms(join(WORK, "mm"), { entryPort: 9801, exitPort: 9802 });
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

describe("SEC1 G: the default deadlines", () => {
  it("the entry market maker publishes 2,250 / 216,000 and the exit 4,500 / 216,000 slots, and a Fast move completes in the web app", async () => {
    const entry = (await (await fetch(`${run.mms.entryUrl}/config`)).json()) as { deadlines: Record<string, string> };
    const exit = (await (await fetch(`${run.mms.exitUrl}/config`)).json()) as { deadlines: Record<string, string> };
    expect(entry.deadlines).toMatchObject({ entryRefundSlots: "2250", entryLateClaimSlots: "216000" });
    expect(exit.deadlines).toMatchObject({ exitRefundSlots: "4500", exitLateClaimSlots: "216000" });

    const to = (await generateKeyPairSigner()).address;
    const before = BigInt((await run.conn.client.solanaRpc.getBalance(to, { commitment: "confirmed" }).send()).value);
    const context = await run.browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "move-amount").fill("0.3");
    await tid(page, "move-to").fill(to);
    await tid(page, "move-level-fast").click();
    await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 120_000 });
    const receiver = (await tid(page, "move-quote-receiver").getAttribute("data-exact")) ?? "";
    await tid(page, "move-get-deposit").click();
    await tid(page, "screen-move-code").waitFor({ state: "visible", timeout: 400_000 });
    await tid(page, "move-code-saved").check();
    await tid(page, "move-code-continue").click();
    await tid(page, "screen-move-deposit").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "move-pay").click();
    await tid(page, "move-done").waitFor({ state: "visible", timeout: 600_000 });
    expect(await tid(page, "move-step").textContent()).toBe("Delivered");
    const after = BigInt((await run.conn.client.solanaRpc.getBalance(to, { commitment: "confirmed" }).send()).value);
    const [whole = "0", frac = ""] = receiver.split(".");
    expect(after - before).toBe(BigInt(`${whole}${frac.padEnd(9, "0")}`));
    await context.close();
  }, 800_000);
});
