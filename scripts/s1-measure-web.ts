// The vault proof in headless Chromium, as the web
// app makes it (the vault helper's WebAssembly, single-threaded), for
// vault_universal and for the transfer1/transfer2 it replaces: each with the
// inputs scripts/s1-measure.ts exported, with and without cross-origin
// isolation. Writes evidence/s1/web-vault-proofs.json.
//
//   B2_S1_BETA_WASM=<wasm-bindgen output of the mainnet-beta helper> B2_S1_BETA_ZK=<its keys> \
//     node --import ./scripts/resolve-ts.mjs scripts/s1-measure-web.ts

import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { encode as cborEncode, decode as cborDecode } from "cborg";
import { chromium } from "playwright";

const ROOT = new URL("..", import.meta.url).pathname;
const RUNS = 3;
const roots: Record<string, string> = {
  "new-wasm": join(ROOT, ".cache", "web-build", "wasm-localnet"),
  "new-zk": join(ROOT, "programs", "vault", "target", "zk", "vault-program"),
  "old-wasm": process.env["B2_S1_BETA_WASM"]!,
  "old-zk": process.env["B2_S1_BETA_ZK"]!,
};
if (!roots["old-wasm"] || !roots["old-zk"]) throw new Error("B2_S1_BETA_WASM and B2_S1_BETA_ZK are required");
const TYPES: Record<string, string> = { ".js": "text/javascript", ".wasm": "application/wasm", ".html": "text/html" };

let isolated = true;
const server = createServer(async (request, response) => {
  const [, root, ...rest] = (request.url ?? "/").split("/");
  const headers: Record<string, string> = isolated ? { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" } : {};
  if (!root || !roots[root]) {
    response.writeHead(200, { ...headers, "content-type": "text/html" }).end("<!doctype html><title>s1</title>");
    return;
  }
  try {
    const bytes = await readFile(join(roots[root]!, ...rest));
    response.writeHead(200, { ...headers, "content-type": TYPES[extname(rest.at(-1) ?? "")] ?? "application/octet-stream" }).end(bytes);
  } catch {
    response.writeHead(404, headers).end();
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

interface Case {
  readonly name: string;
  readonly wasm: "new-wasm" | "old-wasm";
  readonly zk: "new-zk" | "old-zk";
  readonly inputs: string;
}
const cases: Case[] = [
  { name: "transfer1", wasm: "old-wasm", zk: "old-zk", inputs: "beta-transfer-1" },
  { name: "transfer2", wasm: "old-wasm", zk: "old-zk", inputs: "beta-transfer-2" },
  { name: "vault_universal (TRANSFER, 1 note)", wasm: "new-wasm", zk: "new-zk", inputs: "universal-transfer-1" },
  { name: "vault_universal (TRANSFER, 2 notes)", wasm: "new-wasm", zk: "new-zk", inputs: "universal-transfer-2" },
  { name: "vault_universal (lock CLAIM)", wasm: "new-wasm", zk: "new-zk", inputs: "universal-claim" },
];

const browser = await chromium.launch();
const results: Record<string, unknown>[] = [];
try {
  for (const mode of [true, false]) {
    isolated = mode;
    for (const entry of cases) {
      const saved = JSON.parse(await readFile(join(ROOT, ".cache", "s1", `${entry.inputs}.json`), "utf8")) as { circuit: string; proofInputs: string; publicHash: string };
      const request = cborEncode({ op: "prove", body: { circuit: saved.circuit, proofInputs: Buffer.from(saved.proofInputs, "base64"), publicHash: Buffer.from(saved.publicHash, "base64") } });
      const page = await (await browser.newContext()).newPage();
      await page.goto(`${origin}/`);
      const out = await page.evaluate(
        async ({ wasm, zk, circuit, request, runs }) => {
          const module = (await import(`/${wasm}/vault_prover_wasm.js`)) as {
            default(options: { module_or_path: string }): Promise<unknown>;
            loadCircuit(name: string, xbc: Uint8Array, pk: Uint8Array, vk: Uint8Array): void;
            call(request: Uint8Array): Uint8Array;
          };
          await module.default({ module_or_path: `/${wasm}/vault_prover_wasm_bg.wasm` });
          const files = await Promise.all(["circuit.xbc", "pk.bin", "vk.bin"].map(async (file) => new Uint8Array(await (await fetch(`/${zk}/${circuit}/${file}`)).arrayBuffer())));
          module.loadCircuit(circuit, files[0]!, files[1]!, files[2]!);
          const bytes = Uint8Array.from(atob(request), (char) => char.charCodeAt(0));
          const times: number[] = [];
          let last: Uint8Array = new Uint8Array();
          for (let run = 0; run < runs; run++) {
            const started = performance.now();
            last = module.call(bytes);
            times.push(performance.now() - started);
          }
          return { times, last: btoa(String.fromCharCode(...last)), isolated: globalThis.crossOriginIsolated };
        },
        { wasm: entry.wasm, zk: entry.zk, circuit: saved.circuit, request: Buffer.from(request).toString("base64"), runs: RUNS },
      );
      const response = cborDecode(Buffer.from(out.last, "base64")) as { proveMs?: number; error?: { message: string } };
      if (response.error || response.proveMs === undefined) throw new Error(`${entry.name}: ${response.error?.message ?? "no proof"}`);
      const median = [...out.times].sort((a, b) => a - b)[Math.floor(out.times.length / 2)]!;
      results.push({ case: entry.name, circuit: saved.circuit, crossOriginIsolated: out.isolated, ms: out.times.map(Math.round), medianMs: Math.round(median) });
      process.stdout.write(`[s1-measure-web] ${mode ? "isolated" : "not isolated"} ${entry.name}: ${Math.round(median)} ms\n`);
      await page.context().close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
await writeFile(join(ROOT, "evidence", "s1", "web-vault-proofs.json"), `${JSON.stringify({ runs: RUNS, results }, null, 2)}\n`);
