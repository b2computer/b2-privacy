// Writes tests/fixtures/m9-vectors.cbor: the fixed requests milestone 9 test 2
// gives both builds of vault-prover (native and WebAssembly). Random inputs
// are drawn once here; the synthetic outputs and tree come from the native
// test-only binary (`vault-prover-raw`: onetimeBatch, mirrorFixture). Public
// test data only: no wallet's key is in it.
//
//   node scripts/m9-vectors.ts

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decode, encode } from "cborg";

const ROOT = new URL("..", import.meta.url).pathname;
const VAULT = join(ROOT, "programs", "vault", "target", "release");
const ZK_DIR = join(ROOT, "programs", "vault", "target", "zk", "vault-program");
const OUT = join(ROOT, "tests", "fixtures", "m9-vectors.cbor");

function native(binary: string, op: string, body: unknown): Record<string, unknown> {
  const result = spawnSync(join(VAULT, binary), [ZK_DIR], { input: encode({ op, body }), maxBuffer: 1 << 30 });
  if (result.status !== 0) throw new Error(`${binary} ${op}: exit ${result.status}: ${result.stderr.toString().slice(0, 300)}`);
  return decode(result.stdout) as Record<string, unknown>;
}

/** 32 random bytes below the BN254 field modulus (first byte under 0x30). */
const fieldElement = () => {
  const bytes = randomBytes(32);
  bytes[0] = bytes[0]! % 0x30;
  return new Uint8Array(bytes);
};

const vectors: { group: string; name: string; request: Uint8Array }[] = [];
const add = (group: string, name: string, op: string, body: unknown) => vectors.push({ group, name, request: encode({ op, body }) });

for (let arity = 1; arity <= 8; arity++) for (let n = 0; n < 5; n++) add("hashes", `poseidon arity ${arity} #${n}`, "poseidon", { inputs: Array.from({ length: arity }, fieldElement) });
for (let n = 0; n < 40; n++) add("claim", `claim #${n}`, "claim", { secret: fieldElement() });

const materials = Array.from({ length: 20 }, () => new Uint8Array(randomBytes(64)));
const bases = materials.map((material) => native("vault-prover", "addressKey", { material })["viewingPubkey"] as Uint8Array);
materials.forEach((material, n) => add("one-time keys", `address key #${n}`, "addressKey", { material }));
for (let n = 0; n < 40; n++) add("one-time keys", `one-time key #${n}`, "onetimeDerive", { base: bases[n % bases.length], seed: new Uint8Array(randomBytes(32)) });

const batch = native("vault-prover-raw", "onetimeBatch", { base: bases[0], plaintext: new Uint8Array(randomBytes(120)), salt: new Uint8Array(randomBytes(16)), mine: 100, others: 900 }) as { outputs: Record<string, unknown>[] };
add("scan", "scan of 1,000 outputs (100 the key's)", "scan", {
  keys: [
    { kind: "material", secret: materials[0] },
    { kind: "x25519", secret: new Uint8Array(randomBytes(32)) },
  ],
  outputs: batch.outputs.map(({ mine: _mine, ...output }) => output),
});

const fixture = native("vault-prover-raw", "mirrorFixture", { batches: 19 }) as { treeAccount: Uint8Array; tree: Uint8Array; poolProgram: Uint8Array; transactions: unknown[] };
add("mirror", `mirror after ${fixture.transactions.length} transactions`, "mirror", { treeAccount: fixture.treeAccount, tree: fixture.tree, poolProgram: fixture.poolProgram, transactions: fixture.transactions, leaves: [], values: [] });

const values = new Map<string, Uint8Array>();
while (values.size < 1000) {
  const value = fieldElement();
  values.set(Buffer.from(value).toString("hex"), value);
}
add("boundary", "trees of height 32 and 40 after 1,000 appends", "treeRoots", { leaves: Array.from({ length: 1000 }, fieldElement), values: [...values.values()] });

await writeFile(OUT, encode({ version: 1, generated: new Date().toISOString(), vectors }));
console.log(`${OUT}: ${vectors.length} requests (${[...new Set(vectors.map((vector) => vector.group))].join(", ")})`);
