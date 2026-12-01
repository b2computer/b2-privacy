// Read-only: exports mainnet's tree-0 mirror cut at finalized commitment as
// the snapshot the mainnet build pins and downloads on first start
// (docs/SNAPSHOT_FORMAT.md). The endpoint is B2_MAINNET_RPC; it is never
// printed or written. Reads only: getGenesisHash first (it must be mainnet's),
// then the mirror's listing, transactions and tree account reads, and the
// slots at confirmed and finalized before and after the export. Transactions
// come from .cache/mainnet/ (the tree check's cache) where present.
//
//   node --env-file=.env scripts/mainnet-snapshot.ts <snapshot file> <record.json>

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_VAULT_ARTIFACTS, FileTransactionCache, MAINNET_GENESIS_HASH, checkGenesisHash, connect, mirrorFor } from "b2-core";

const [file, recordFile] = process.argv.slice(2);
const endpoint = process.env["B2_MAINNET_RPC"];
if (!file || !recordFile || !endpoint) {
  process.stderr.write("usage: B2_MAINNET_RPC=… node scripts/mainnet-snapshot.ts <snapshot file> <record.json>\n");
  process.exit(2);
}
const ROOT = new URL("..", import.meta.url).pathname;
const methods = new Map<string, number>();
const methodOf = (body: string) => {
  try {
    return (JSON.parse(body) as { method?: string }).method ?? "?";
  } catch {
    return "?";
  }
};

await checkGenesisHash(endpoint, MAINNET_GENESIS_HASH);
const conn = await connect({
  endpoints: { solanaRpcUrl: endpoint, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" },
  allowOrigins: [new URL(endpoint).origin],
  onRequest: (request) => {
    const method = methodOf(request.body);
    methods.set(method, (methods.get(method) ?? 0) + 1);
  },
});
const rpc = conn.client.solanaRpc;
const slots = async () => ({
  confirmed: (await rpc.getSlot({ commitment: "confirmed" }).send()).toString(),
  finalized: (await rpc.getSlot({ commitment: "finalized" }).send()).toString(),
});
const before = await slots();
const mirror = mirrorFor(conn, DEFAULT_VAULT_ARTIFACTS, new FileTransactionCache(join(ROOT, ".cache", "mainnet")));
const exported = await mirror.exportTo(file);
const after = await slots();
const bytes = await readFile(file);
const record = {
  readOnly: "getGenesisHash, getSlot, getSignaturesForAddress, getTransaction and getAccountInfo only; no keys, no transaction sent",
  genesisHash: MAINNET_GENESIS_HASH,
  tree: conn.client.tree,
  slotsBeforeExport: before,
  slotsAfterExport: after,
  export: exported,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.length,
  requests: Object.fromEntries([...methods.entries()].sort()),
};
if ([...methods.keys()].some((method) => /send|request|simulate/i.test(method))) throw new Error("a request other than a read was made");
await writeFile(recordFile, `${JSON.stringify(record, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
