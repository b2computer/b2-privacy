// COPY1 browser acceptance tests (A, C, Decision 3):
//   A  Send privately, How it works, and Add funds render the two market-maker disclosure paragraphs verbatim, exactly once.
//   C  Send privately shows 0.00075 SOL for 1 SOL to a b2: address; for 0.1, 1 and 2.5 SOL on every screen the displayed fee is never below charged.
//   Decision 3  When a b2: address is entered, the public-entry note appears directly under the "Strongest privacy" line.

import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { generateKeyPairSigner } from "@solana/kit";
import { B2Keys, DEFAULT_VAULT_CONFIG, encodeVaultAddress, generateMnemonic, vaultClaim } from "b2-core";
import { DEFAULT_SPREAD, entryAmounts } from "b2-settlement-client";
import { lamportsOf } from "../src/sol-format.ts";
import { serveApp, type Served } from "./serve.js";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const WORK = join(ROOT, ".cache", "copy1-web");
const PORT = 5189;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ENTRY_PORT = 9823;
const EXIT_PORT = 9824;
const ENTRY_MM = `http://127.0.0.1:${ENTRY_PORT}`;
const EXIT_MM = `http://127.0.0.1:${EXIT_PORT}`;

const P1 = "By design, the entry market maker sees the sender and the exit market maker sees the recipient. Neither needs to see both.";
const P2 = "Today, in the launch phase, B2 operates both market makers. That means B2 itself could connect the two ends of a transfer. Independent operators will remove this, and until then you are trusting B2 not to.";
const B2_PUBLIC_NOTE = "The payment from your wallet into B2 is public: others can see that you used B2 and how much you paid. They cannot see who received it.";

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
      res.writeHead(200, headers).end(
        JSON.stringify({
          role,
          spreadBps: 7.5,
          minSpreadLamports: "150000",
          protocolFeeBps: 25,
          minMoveLamports: "10000000",
          maxMoveLamports: "5000000000",
          minPartPayoutLamports: "2000000",
          deadlines: { entryRefundSlots: "2250", entryLateClaimSlots: "216000", exitRefundSlots: "4500" },
        }),
      );
      return;
    }
    res.writeHead(404, headers).end("{}");
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

const count = (text: string, needle: string) => text.split(needle).length - 1;
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

const run = {
  browser: undefined as unknown as Browser,
  server: undefined as Served | undefined,
  mms: [] as Server[],
  dist: join(WORK, "dist"),
};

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

describe("COPY1 web: disclosure paragraphs, b2: public-entry note, and never-understated fees", () => {
  it("A + C + Decision 3: disclosure on Send privately, How it works, and Add funds; b2: public-entry note; fees for 0.1, 1 and 2.5 SOL never below charged", async () => {
    const keys = await B2Keys.fromMnemonic(generateMnemonic());
    const b2Addr = encodeVaultAddress({ viewingPublicKey: keys.receiveKeypair(1).viewingPublicKey(), claim: await vaultClaim(DEFAULT_VAULT_CONFIG, keys.vaultSecret(1)) });
    keys.destroy();
    const solAddr = (await generateKeyPairSigner()).address;

    const context = await run.browser.newContext({ viewport: { width: 1100, height: 860 } });
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
    await tid(page, "screen-send-privately").waitFor({ state: "visible", timeout: 180_000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="move-pop-fast-rates"]')?.textContent?.includes("%"), null, { timeout: 120_000 });

    // A: Send privately shows the two paragraphs verbatim, exactly once.
    const spText = (await tid(page, "screen-send-privately").innerText()).replace(/\s+/g, " ");
    expect(count(spText, P1)).toBe(1);
    expect(count(spText, P2)).toBe(1);

    // Decision 3 & C (b2: destination): 0.1, 1, 2.5 SOL.
    await tid(page, "move-to").fill(b2Addr);
    await tid(page, "move-b2-note").waitFor({ state: "visible" });
    const b2NoteText = (await tid(page, "move-b2-note").innerText()).replace(/\s+/g, " ");
    expect(b2NoteText).toContain("Strongest privacy: the recipient's address never appears on-chain.");
    expect(b2NoteText).toContain(B2_PUBLIC_NOTE);
    expect(b2NoteText.indexOf("Strongest privacy")).toBeLessThan(b2NoteText.indexOf(B2_PUBLIC_NOTE));

    for (const [textAmt, lamportsAmt] of [
      ["0.1", 100_000_000n],
      ["1", 1_000_000_000n],
      ["2.5", 2_500_000_000n],
    ] as const) {
      await tid(page, "move-amount").fill(textAmt);
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 60_000 });
      const detail = (await tid(page, "move-quote-detail").textContent()) ?? "";
      const m = /fee ([0-9.,]+) SOL/.exec(detail);
      expect(m, `b2 detail for ${textAmt}: ${detail}`).not.toBeNull();
      const charged = entryAmounts(lamportsAmt, DEFAULT_SPREAD).spread;
      if (textAmt === "1") expect(m![1]).toBe("0.00075");
      expect(lamportsOf(m![1]!), `b2 fee for ${textAmt}`).toBeGreaterThanOrEqual(charged);
    }

    // C (Solana destination): 0.1, 1, 2.5 SOL across all levels.
    await tid(page, "move-to").fill(solAddr);
    expect(await tid(page, "move-b2-note").isHidden()).toBe(true);
    for (const [textAmt, lamportsAmt] of [
      ["0.1", 100_000_000n],
      ["1", 1_000_000_000n],
      ["2.5", 2_500_000_000n],
    ] as const) {
      await tid(page, "move-amount").fill(textAmt);
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 60_000 });
      for (const level of ["fast", "standard", "maximum"] as const) {
        await tid(page, `move-level-${level}`).click();
        await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-testid="move-quote"]')?.dataset["state"] === "ready", null, { timeout: 30_000 });
        const exactReceiver = lamportsOf((await tid(page, "move-quote-receiver").getAttribute("data-exact")) ?? "0");
        const charged = lamportsAmt - exactReceiver;
        const detail = (await tid(page, "move-quote-detail").textContent()) ?? "";
        const m = /fees ([0-9.,]+) SOL/.exec(detail);
        expect(m, `sol detail ${level} ${textAmt}: ${detail}`).not.toBeNull();
        expect(lamportsOf(m![1]!), `sol fee ${level} ${textAmt}`).toBeGreaterThanOrEqual(charged);
      }
    }

    // A: How it works shows the two paragraphs verbatim, exactly once.
    await tid(page, "sp-how-it-works").click();
    await tid(page, "screen-how-it-works").waitFor({ state: "visible" });
    const howText = (await tid(page, "screen-how-it-works").innerText()).replace(/\s+/g, " ");
    expect(count(howText, P1)).toBe(1);
    expect(count(howText, P2)).toBe(1);

    // A + C: Add funds shows the two paragraphs verbatim, exactly once, and fees for 0.1, 1 and 2.5 SOL are never below charged.
    await tid(page, "how-open-wallet").click();
    await tid(page, "screen-onboarding").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "onboarding-create").click();
    await tid(page, "screen-save-key").waitFor({ state: "visible" });
    await tid(page, "savekey-skip").click();
    await tid(page, "screen-home").waitFor({ state: "visible", timeout: 180_000 });
    await tid(page, "home-add-funds").click();
    await tid(page, "screen-add-funds").waitFor({ state: "visible" });
    const addText = (await tid(page, "screen-add-funds").innerText()).replace(/\s+/g, " ");
    expect(count(addText, P1)).toBe(1);
    expect(count(addText, P2)).toBe(1);

    for (const [textAmt, lamportsAmt, expectedGet] of [
      ["0.1", 100_000_000n, "0.09985"],
      ["1", 1_000_000_000n, "0.99925"],
      ["2.5", 2_500_000_000n, "2.498125"],
    ] as const) {
      await tid(page, "add-amount").fill(textAmt);
      await page.waitForFunction(
        (want) => {
          const t = document.querySelector('[data-testid="add-quote"]')?.textContent ?? "";
          return t.startsWith(`You get ${want} SOL`);
        },
        expectedGet,
        { timeout: 30_000 },
      );
      const quote = (await tid(page, "add-quote").textContent()) ?? "";
      const m = /fee ([0-9.,]+) SOL/.exec(quote);
      expect(m, `add-quote for ${textAmt}: ${quote}`).not.toBeNull();
      const charged = entryAmounts(lamportsAmt, DEFAULT_SPREAD).spread;
      if (textAmt === "1") expect(m![1]).toBe("0.00075");
      expect(lamportsOf(m![1]!), `add-quote fee for ${textAmt}`).toBeGreaterThanOrEqual(charged);
    }

    await context.close();
  }, 600_000);
});
