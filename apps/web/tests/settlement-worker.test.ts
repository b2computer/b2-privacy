// T11 of milestone S2: b2-settlement-crypto built for the browser (no Node
// shims) runs in a module worker in headless Chromium and gives the committed
// test vectors; it also times the DLEQ proof there (deliverable C). With
// B2_S2_MEASURE_OUT set, the timings are written there.

import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const OUT = join(ROOT, ".cache", "web-test", "settlement-worker");
const RUNS = 3;
const TYPES: Record<string, string> = { ".js": "text/javascript", ".wasm": "application/wasm", ".html": "text/html" };

let server: Server;
let origin = "";

beforeAll(async () => {
  await rm(OUT, { recursive: true, force: true });
  await build({
    configFile: false,
    logLevel: "warn",
    build: {
      outDir: OUT,
      emptyOutDir: true,
      target: "es2022",
      minify: false,
      lib: { entry: join(APP, "tests", "settlement", "worker.ts"), formats: ["es"], fileName: () => "worker.js" },
    },
  });
  // The pool SDK's Poseidon loads its WebAssembly beside the module that imports it.
  const hasher = join(realpathSync(join(ROOT, "node_modules", "@heliuslabs", "spr")), "..", "..", "@lightprotocol", "hasher.rs", "dist");
  for (const name of ["light_wasm_hasher_bg.wasm", "hasher_wasm_simd_bg.wasm"]) await cp(join(hasher, name), join(OUT, name));
  await writeFile(join(OUT, "index.html"), "<!doctype html><title>settlement worker</title>");
  server = createServer(async (request, response) => {
    const name = (request.url ?? "/").split("?")[0] === "/" ? "index.html" : (request.url ?? "").slice(1).split("?")[0]!;
    try {
      const bytes = await readFile(join(OUT, name));
      response.writeHead(200, { "content-type": TYPES[extname(name)] ?? "application/octet-stream", "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" }).end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server?.close(resolve));
});

describe("S2 b2-settlement-crypto in a browser worker", () => {
  it("T11 the browser build uses no Node API and, in a module worker, gives the committed vectors and verifying DLEQ proofs", async () => {
    const bundle = (await Promise.all((await readdir(OUT)).filter((name) => name.endsWith(".js")).map((name) => readFile(join(OUT, name), "utf8")))).join("\n");
    expect(bundle).not.toMatch(/from\s+["']node:|require\(["'](node:)?(fs|path|crypto|child_process|os|url)["']\)|import\(["']node:/);
    const vectors = JSON.parse(await readFile(join(ROOT, "packages", "settlement-crypto", "tests", "vectors.json"), "utf8")) as {
      shares: { index: number; s: string; sEd: string; sBj: string }[];
      splitKey: { address: string };
      reveal: { s: string; reveal: string };
      authCode: { W: string };
      lock: { owner: string };
    };
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${origin}/`);
      const result = (await page.evaluate(
        ([vectorsArg, runs]) =>
          new Promise<unknown>((resolve) => {
            const worker = new Worker("/worker.js", { type: "module" });
            const timer = setTimeout(() => resolve({ ok: false, error: "the worker did not answer in 300 s" }), 300_000);
            worker.onmessage = (event) => {
              clearTimeout(timer);
              resolve(event.data);
            };
            worker.onerror = (event) => {
              clearTimeout(timer);
              resolve({ ok: false, error: event.message || "the worker failed to load" });
            };
            worker.postMessage({ vectors: vectorsArg, runs });
          }),
        [vectors, RUNS] as const,
      )) as {
        ok: boolean;
        error?: string;
        shares: { index: number; s: string; sEd: string; sBj: string }[];
        address: string;
        reveal: string;
        opened: string;
        owner: string;
        codeHash: string;
        signed: boolean;
        dleq: { proveMs: number; verifyMs: number; bytes: number; verified: boolean }[];
        isolated: boolean;
      };
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(result.shares).toEqual(vectors.shares.map(({ index, s, sEd, sBj }) => ({ index, s, sEd, sBj })));
      expect(result.address).toBe(vectors.splitKey.address);
      expect(result.reveal).toBe(vectors.reveal.reveal);
      expect(result.opened).toBe(vectors.reveal.s);
      expect(result.owner).toBe(vectors.lock.owner);
      expect(result.codeHash).toBe(vectors.authCode.W);
      expect(result.signed).toBe(true);
      expect(result.dleq.every((run) => run.verified)).toBe(true);
      const out = process.env["B2_S2_MEASURE_OUT"];
      if (out) {
        await mkdir(join(out, ".."), { recursive: true });
        await writeFile(out, `${JSON.stringify({ browser: (await browser.version()), crossOriginIsolated: result.isolated, dleq: result.dleq }, null, 2)}\n`);
      }
    } finally {
      await browser.close();
    }
  });
});
