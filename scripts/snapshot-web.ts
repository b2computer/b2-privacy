// pnpm snapshot:web [--no-deploy]
//
// A fresh tree snapshot for the web wallet, then the site rebuilt and
// redeployed with it. Read-only on chain; the endpoint is the server-side
// RPC, B2_MAINNET_RPC from .env (never the key the site ships, never printed).
//
//  1. Builds the native vault helper (it encodes and checks web snapshots).
//  2. Checks the endpoint is mainnet (getGenesisHash).
//  3. Syncs the tree mirror from its first transaction (transactions cached in
//     .cache/mainnet/, a saved checkpoint discarded), cuts it at the newest
//     finalized slot and replays the cut: both roots and both root histories
//     must equal the tree account read at finalized, or nothing is written.
//  4. Encodes the cut with the replay's checkpoint as a web snapshot, decodes
//     it again (the checkpoint's trees rebuilt and checked against its roots),
//     gzips it to .cache/mainnet/B2-web-snapshot-<slot>.bin.gz and pins its
//     path and sha256 in apps/web/mainnet-beta.json (version 1, unchanged:
//     the market makers' and the app's fallback). From it, the version 2
//     files (scripts/websnapshot-v2.ts) in .cache/mainnet/B2-web-snapshot-v2-<slot>/,
//     each sha256 pinned there too.
//  5. Unless --no-deploy: pnpm build:web --mainnet, writes the delta feed's
//     base (R2 b2-feed, feed/base.json: the snapshot's sha256 and last
//     transaction, so the feed starts after it), then deploys apps/web (the
//     build and the feed's Pages Function) to Cloudflare Pages (project b2-app;
//     wrangler from B2_WRANGLER, else the feed's).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { DEFAULT_VAULT_ARTIFACTS, FileTransactionCache, MAINNET_GENESIS_HASH, callVaultHelper, checkGenesisHash, connect, mirrorFor } from "b2-core";
import { writeWebSnapshotV2 } from "./websnapshot-v2.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const PINNED = join(ROOT, "apps", "web", "mainnet-beta.json");
const deploy = !process.argv.includes("--no-deploy");
const say = (text: string) => process.stdout.write(`[snapshot:web] ${text}\n`);
const run = (command: string, args: string[], cwd = ROOT) => {
  const result = spawnSync(command, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`);
};

async function setting(name: string): Promise<string | undefined> {
  if (process.env[name]) return process.env[name];
  const text = await readFile(join(ROOT, ".env"), "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match?.[1] === name) return match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return undefined;
}

const endpoint = await setting("B2_MAINNET_RPC");
if (!endpoint || !/^https:\/\/\S+$/.test(endpoint)) throw new Error("B2_MAINNET_RPC (an https URL) is missing from .env");

say("building the native vault helper");
run("cargo", ["build", "--release", "-p", "vault-prover"], join(ROOT, "programs", "vault"));

await checkGenesisHash(endpoint, MAINNET_GENESIS_HASH);
const requests = new Map<string, number>();
const conn = await connect({
  endpoints: { solanaRpcUrl: endpoint, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" },
  allowOrigins: [new URL(endpoint).origin],
  onRequest: (request) => {
    let method = "?";
    try {
      method = (JSON.parse(request.body) as { method?: string }).method ?? "?";
    } catch {
      // not JSON-RPC
    }
    requests.set(method, (requests.get(method) ?? 0) + 1);
  },
});

say("syncing the tree mirror and cutting it at finalized");
const cache = new FileTransactionCache(join(ROOT, ".cache", "mainnet"));
// Every transaction is replayed from the start: a checkpoint saved by an earlier run is not trusted.
await cache.saveMirrorState(undefined);
const mirror = mirrorFor(conn, DEFAULT_VAULT_ARTIFACTS, cache);
let last = 0;
mirror.onFetchProgress = (fetched, missing) => {
  if (fetched === missing || Date.now() - last > 15_000) {
    last = Date.now();
    say(`  fetched ${fetched} of ${missing} new transactions`);
  }
};
const snapshot = await mirror.webSnapshot();
if (snapshot.checkedAgainst !== "finalized tree account") throw new Error(`the cut was checked against ${snapshot.checkedAgainst}, not the finalized tree account`);
if ([...requests.keys()].some((method) => /send|request|simulate/i.test(method))) throw new Error("a request other than a read was made");

const decoded = (await callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "webSnapshotDecode", { bytes: snapshot.bytes })) as { listing: { ok: boolean }[] };
if (decoded.listing.filter((entry) => entry.ok).length !== snapshot.transactions) throw new Error("the web snapshot does not decode to the cut");

const gz = gzipSync(snapshot.bytes, { level: 9 });
const sha256 = createHash("sha256").update(gz).digest("hex");
const file = join(ROOT, ".cache", "mainnet", `B2-web-snapshot-${snapshot.finalizedSlot ?? "empty"}.bin.gz`);
await writeFile(file, gz);
// Version 2 for the web app, from the same cut: the core (listing and full checkpoint) and the scan parts.
// Version 1 stays as it is, for the market makers (MM_SNAPSHOT_FILE) and as the app's fallback.
const v2Dir = join(ROOT, ".cache", "mainnet", `B2-web-snapshot-v2-${snapshot.finalizedSlot ?? "empty"}`);
const v2 = await writeWebSnapshotV2(gz, v2Dir);
const pinned = JSON.parse(await readFile(PINNED, "utf8")) as Record<string, unknown>;
pinned["snapshotFile"] = relative(ROOT, file);
pinned["snapshotSha256"] = sha256;
pinned["snapshotV2"] = { dir: relative(ROOT, v2Dir), core: v2.core.sha256, parts: v2.parts.map((part) => part.sha256) };
await writeFile(PINNED, `${JSON.stringify(pinned, null, 2)}\n`);
const v2Bytes = v2.core.bytes + v2.parts.reduce((sum, part) => sum + part.bytes, 0);
say(
  `${relative(ROOT, file)}: ${decoded.listing.length} listed, ${snapshot.transactions} transactions, cut at slot ${snapshot.finalizedSlot} (newest finalized ${snapshot.newestFinalizedSlot}), ${(gz.length / 1048576).toFixed(1)} MiB, sha256 ${sha256}; version 2: core ${(v2.core.bytes / 1048576).toFixed(1)} MiB, ${v2.parts.length} scan parts, ${(v2Bytes / 1048576).toFixed(1)} MiB in all; requests ${JSON.stringify(Object.fromEntries(requests))}`,
);

if (deploy) {
  say("building the mainnet site");
  run("node", [join(ROOT, "apps", "web", "scripts", "build.ts"), "--mainnet"]);
  const wrangler = (await setting("B2_WRANGLER")) ?? join(ROOT, "apps", "feed", "node_modules", ".bin", "wrangler");
  // The delta feed rebases on this snapshot: its next run starts a manifest from the snapshot's last transaction.
  const base = join(ROOT, ".cache", "mainnet", "feed-base.json");
  await writeFile(base, `${JSON.stringify({ sha256, slot: Number(snapshot.finalizedSlot), signature: snapshot.lastSignature })}\n`);
  say("writing the delta feed's base (R2 b2-feed, feed/base.json)");
  run(wrangler, ["r2", "object", "put", "b2-feed/feed/base.json", "--file", base, "--content-type", "application/json", "--remote"], join(ROOT, "apps", "feed"));
  say("deploying apps/web to Cloudflare Pages (b2-app), with the feed's Function");
  run(wrangler, ["pages", "deploy", "dist", "--project-name", "b2-app", "--branch", "main", "--commit-dirty=true"], join(ROOT, "apps", "web"));
}
