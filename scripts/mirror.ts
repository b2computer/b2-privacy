// The tree mirror's snapshot commands, on localnet (loopback endpoints from
// the environment, as b2-core requires):
//
//   pnpm mirror export <file> [--cache <dir>]   sync the mirror, cut it at finalized and write a snapshot
//   pnpm mirror import <file> [--cache <dir>]   load a snapshot, sync it to the tip and check it
//
// The snapshot holds public chain data only (format: docs/SNAPSHOT_FORMAT.md).
// Import prints whether it was accepted; a rejected snapshot is discarded and
// the mirror rebuilt from the chain.
import { join } from "node:path";
import { DEFAULT_VAULT_ARTIFACTS, FileTransactionCache, connect, endpointsFromEnv, mirrorFor } from "b2-core";

const [command, file, ...rest] = process.argv.slice(2);
const cacheAt = rest.indexOf("--cache");
const cacheDir = cacheAt >= 0 ? rest[cacheAt + 1]! : join(new URL("..", import.meta.url).pathname, ".cache", "transactions");
if ((command !== "export" && command !== "import") || !file) {
  process.stderr.write("usage: pnpm mirror export|import <file> [--cache <dir>]\n");
  process.exit(2);
}
const conn = await connect({ endpoints: endpointsFromEnv() });
const mirror = mirrorFor(conn, DEFAULT_VAULT_ARTIFACTS, new FileTransactionCache(cacheDir));
if (command === "export") {
  const written = await mirror.exportTo(file);
  process.stdout.write(`${JSON.stringify({ exported: file, ...written })}\n`);
} else {
  const result = await mirror.importFrom(file);
  process.stdout.write(
    `${JSON.stringify({
      imported: file,
      accepted: result.accepted,
      ...(result.rejection ? { rejection: { code: result.rejection.code, message: result.rejection.message } } : {}),
      status: result.state.status,
      rebuiltFromChain: result.state.rebuilt,
      fromSnapshot: result.fromSnapshot,
      fetched: result.state.fetched,
    })}\n`,
  );
  if (!result.accepted) process.exitCode = 1;
}
