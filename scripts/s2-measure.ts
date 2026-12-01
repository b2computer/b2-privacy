// The DLEQ proof's size and its prove and verify
// times in Node (the first run builds the generator tables; then warm runs).
// The browser numbers come from apps/web/tests/settlement-worker.test.ts with
// B2_S2_MEASURE_OUT. Writes evidence/s2/node.json.
//
//   node --import ./scripts/resolve-ts.mjs scripts/s2-measure.ts

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { packPoint, proveDleq, randomShare, ready, sharePublic, verifyDleq } from "b2-settlement-crypto";

const ROOT = new URL("..", import.meta.url).pathname;
const RUNS = 10;

await ready();
const runs: { proveMs: number; verifyMs: number; bytes: number; verified: boolean }[] = [];
for (let run = 0; run <= RUNS; run++) {
  const share = randomShare();
  const pub = sharePublic(share);
  let started = performance.now();
  const proof = proveDleq(share, `measure-${run}`);
  const proveMs = performance.now() - started;
  started = performance.now();
  const verified = verifyDleq(pub.ed, packPoint(pub.bj), proof, `measure-${run}`);
  runs.push({ proveMs: Math.round(proveMs), verifyMs: Math.round(performance.now() - started), bytes: proof.length, verified });
}
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const warm = runs.slice(1);
const result = {
  node: process.version,
  bytes: runs[0]!.bytes,
  first: runs[0],
  warm: { runs: warm.length, proveMedianMs: median(warm.map((run) => run.proveMs)), verifyMedianMs: median(warm.map((run) => run.verifyMs)) },
  runs,
};
await mkdir(join(ROOT, "evidence", "s2"), { recursive: true });
await writeFile(join(ROOT, "evidence", "s2", "node.json"), `${JSON.stringify(result, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ bytes: result.bytes, first: result.first, warm: result.warm })}\n`);
