// The web wallet as a static folder for Cloudflare Pages.
//
//   pnpm build:web                         localnet build (RPC 127.0.0.1:8899, relay 127.0.0.1:8790)
//   pnpm build:web --mainnet               mainnet-beta build (default RPC: B2_WEB_RPC_URL from .env,
//                                          fee relay: B2_WEB_RELAY_URL from .env,
//                                          paced at B2_WEB_RPC_RPS requests per second per user, default 2)
//   options: --out <dir> (apps/web/dist); localnet: --relay <url>, --snapshot <file> (its version 2 derived,
//            or --snapshot-v2 <dir>, or none with --no-snapshot-v2), --rpc <url>,
//            --rpc-rps <n> (paced as mainnet is), --exit-rpc <url>, --entry-mm <url>, --exit-mm <url>
//
// It builds the vault helper as WebAssembly for the network, checks every
// pinned file (vault keys against docs/SETUP.md, pool keys and runtimes against
// @heliuslabs/spr-web-prover's pins, the snapshot against mainnet-beta.json),
// bundles the page with Vite (hashed file names), copies the pinned files under
// /pinned/ and writes _headers and _redirects. It never prints the RPC URL.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { build } from "vite";
import { siteHeaders } from "../src/headers.ts";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const VAULT = join(ROOT, "programs", "vault");
/** The mainnet beta keeps transfer1 and transfer2; localnet runs vault_universal. */
/** Both networks' programs run vault_universal: mainnet since the S5c upgrade (`--features mainnet`). */
const CIRCUITS = ["deposit", "release", "shield", "vault_universal", "unshield"] as const;
const POOL_KEYS = ["transfer_confidential_1_2.key", "transfer_confidential_2_2.key"] as const;
/** Cloudflare Pages serves files of at most 25 MiB; snapshot parts stay well below. */
const MAX_FILE = 25 * 1024 * 1024;
const PART = 20 * 1024 * 1024;
/** Requests per second to the default RPC, per user, unless .env sets B2_WEB_RPC_RPS. */
const DEFAULT_RPC_RPS = 2;

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const mainnet = args.includes("--mainnet");
const network = mainnet ? "mainnet-beta" : "localnet";
const OUT = resolve(option("--out") ?? join(APP, "dist"));
const say = (text: string) => process.stdout.write(`[build:web] ${text}\n`);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const run = (command: string, list: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
  const result = spawnSync(command, list, { stdio: ["ignore", "ignore", "inherit"], ...options });
  if (result.status !== 0) throw new Error(`${command} ${list[0]} failed`);
};

/** One variable of the environment, or of .env (B2_WEB_ENV_FILE names another file); never printed. */
async function secretSetting(name: string): Promise<string | undefined> {
  if (process.env[name]) return process.env[name];
  const text = await readFile(process.env["B2_WEB_ENV_FILE"] ?? join(ROOT, ".env"), "utf8").catch(() => "");
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match?.[1] === name) return match[2]!.replace(/^(["'])(.*)\1$/, "$2") || undefined;
  }
  return undefined;
}

/** An https URL setting the mainnet build cannot do without; the error names it, never its value. */
async function httpsSetting(name: string, purpose: string): Promise<string> {
  const value = await secretSetting(name);
  if (!value || !/^https:\/\/[^\s/]+(\/\S*)?$/.test(value)) throw new Error(`${name} (an https URL) is missing from .env: ${purpose}`);
  return value;
}

// 0. Mainnet settings first, so a missing one fails before anything is built. With Send
// privately on (B2_SEND_PRIVATELY=1), the exit side's RPC and both market makers are required.
const sendPrivately = mainnet ? (await secretSetting("B2_SEND_PRIVATELY")) === "1" : process.env["B2_SEND_PRIVATELY"] !== "0";
const defaultRpcUrl = mainnet ? await httpsSetting("B2_WEB_RPC_URL", "the RPC the site ships") : (option("--rpc") ?? "http://127.0.0.1:8899");
const exitRpcUrl = !mainnet ? (option("--exit-rpc") ?? defaultRpcUrl) : sendPrivately ? await httpsSetting("B2_WEB_RPC_URL_EXIT", "Send privately reads the exit side through another RPC") : "";
const entryMm = !mainnet ? (option("--entry-mm") ?? process.env["B2_ENTRY_MM"] ?? (sendPrivately ? "http://127.0.0.1:9801" : "")) : sendPrivately ? await httpsSetting("B2_WEB_MM_ENTRY_URL", "Send privately's entry market maker") : "";
const relayUrl = mainnet ? await httpsSetting("B2_WEB_RELAY_URL", "the fee relay the site uses") : (option("--relay") ?? "http://127.0.0.1:8790");
const exitMm = !mainnet ? (option("--exit-mm") ?? process.env["B2_EXIT_MM"] ?? (sendPrivately ? "http://127.0.0.1:9802" : "")) : sendPrivately ? await httpsSetting("B2_WEB_MM_EXIT_URL", "Send privately's exit market maker") : "";

// 1. The vault helper as WebAssembly, for this network's program.
const wasmDir = join(ROOT, ".cache", "web-build", `wasm-${network}`);
say(`vault helper as WebAssembly (${network})`);
const targetDir = join(VAULT, "target", mainnet ? "beta-wasm" : "web-wasm");
const env: NodeJS.ProcessEnv = { ...process.env, CARGO_TARGET_DIR: targetDir };
delete env["RUSTFLAGS"];
run("cargo", ["build", "--release", "--target", "wasm32-unknown-unknown", "-p", "vault-prover-wasm", ...(mainnet ? ["--no-default-features", "--features", "mainnet"] : [])], { cwd: VAULT, env });
await rm(wasmDir, { recursive: true, force: true });
run("wasm-bindgen", ["--target", "web", "--out-dir", wasmDir, join(targetDir, "wasm32-unknown-unknown", "release", "vault_prover_wasm.wasm")]);
const vaultWasmSha256 = sha256(await readFile(join(wasmDir, "vault_prover_wasm_bg.wasm")));

// 2. The vault keys: mainnet's are the ones docs/SETUP.md records.
const pinned = JSON.parse(await readFile(join(APP, "mainnet-beta.json"), "utf8")) as Record<string, string>;
const keysDir = mainnet ? join(ROOT, pinned["vaultKeys"]!) : join(VAULT, "target", "zk", "vault-program");
// The mainnet keys: deposit, release and shield of docs/SETUP.md, vault_universal and unshield of docs/mainnet-rollout.md.
const setup = mainnet ? (await readFile(join(ROOT, "docs", "SETUP.md"), "utf8")) + (await readFile(join(ROOT, "docs", "mainnet-rollout.md"), "utf8")) : "";
const copies: { from: string; to: string }[] = [];
const pinnedFile = async (label: string, from: string) => {
  const bytes = await readFile(from);
  const digest = sha256(bytes);
  copies.push({ from, to: `pinned/${digest}` });
  return { label, path: `/pinned/${digest}`, sha256: digest, bytes: bytes.length };
};
const vault = [];
for (const circuit of CIRCUITS) {
  const files: Record<string, Awaited<ReturnType<typeof pinnedFile>>> = {};
  for (const file of ["circuit.xbc", "pk.bin", "vk.bin"]) {
    const entry = await pinnedFile(`vault key ${circuit}/${file}`, join(keysDir, circuit, file));
    if (mainnet && file !== "circuit.xbc" && !setup.includes(`| ${circuit} | \`${file}\` | \`${entry.sha256}\` |`)) throw new Error(`${circuit}/${file} is not a key docs/SETUP.md or docs/mainnet-rollout.md records`);
    files[file] = entry;
  }
  vault.push({ circuit, xbc: files["circuit.xbc"]!, pk: files["pk.bin"]!, vk: files["vk.bin"]! });
}
if (mainnet) run("shasum", ["-a", "256", "--check", "--quiet", "SHA256SUMS"], { cwd: keysDir });

// 3. The pool prover: its runtimes and the two zopro keys, by the package's own pins.
const proverPackage = join(APP, "node_modules", "@heliuslabs", "spr-web-prover");
const proverVersion = (JSON.parse(await readFile(join(proverPackage, "package.json"), "utf8")) as { version: string }).version;
if (proverVersion !== "0.7.0-alpha") throw new Error(`@heliuslabs/spr-web-prover is ${proverVersion}, not 0.7.0-alpha`);
const runtimeDir = join(proverPackage, "dist", "runtime");
const manifest = JSON.parse(await readFile(join(runtimeDir, "manifest.json"), "utf8")) as { files: { path: string; sha256: string }[] };
const runtimeSha = (path: string) => manifest.files.find((file) => file.path === path)!.sha256;
const poolRuntime = { single: runtimeSha("single/zopro_spr_bg.wasm"), threads: runtimeSha("threads/zopro_spr_bg.wasm") };
const poolRuntimeBytes = { single: (await stat(join(runtimeDir, "single", "zopro_spr_bg.wasm"))).size, threads: (await stat(join(runtimeDir, "threads", "zopro_spr_bg.wasm"))).size };
for (const [kind, digest] of Object.entries(poolRuntime)) if (sha256(await readFile(join(runtimeDir, kind, "zopro_spr_bg.wasm"))) !== digest) throw new Error(`the ${kind} runtime differs from its manifest`);
const { KEY_DIGESTS } = (await import(join(proverPackage, "dist", "key-digests.js"))) as { KEY_DIGESTS: Record<string, { file: string; size: number; sha256: string; keySha256: string }> };
const poolKeysDir = join(ROOT, ".cache", "web-build", "pool-keys");
const poolDigest = sha256(Buffer.from(POOL_KEYS.map((name) => KEY_DIGESTS[name]!.sha256).join(""))).slice(0, 16);
const poolKeyBase = `/pinned/pool-${poolDigest}/`;
const poolKeys = [];
for (const name of POOL_KEYS) {
  const digest = KEY_DIGESTS[name]!;
  const file = join(poolKeysDir, digest.file);
  const have = await readFile(file).catch(() => undefined);
  if (!have || sha256(have) !== digest.sha256) {
    say(`pool key ${digest.file}: installing (the package's installer checks its size and sha256)`);
    run("node", [join(proverPackage, "dist", "scripts", "install-keys.mjs"), "--output", poolKeysDir, "--keys", name]);
  }
  const bytes = await readFile(file);
  if (sha256(bytes) !== digest.sha256 || bytes.length !== digest.size) throw new Error(`${digest.file} is not the key the prover pins`);
  copies.push({ from: file, to: `${poolKeyBase.slice(1)}${digest.file}` });
  poolKeys.push({ label: `pool key ${digest.file}`, path: `${poolKeyBase}${digest.file}`, sha256: digest.sha256, bytes: bytes.length });
}

// The pool SDK's Poseidon (@lightprotocol/hasher.rs) loads its WebAssembly beside the bundle, by fixed names.
const sprPackage = (await import("node:fs")).realpathSync(join(ROOT, "node_modules", "@heliuslabs", "spr"));
const hasherDir = join(sprPackage, "..", "..", "@lightprotocol", "hasher.rs", "dist");
const hasher = [];
for (const name of ["light_wasm_hasher_bg.wasm", "hasher_wasm_simd_bg.wasm"]) {
  const bytes = await readFile(join(hasherDir, name));
  copies.push({ from: join(hasherDir, name), to: `assets/${name}` });
  hasher.push({ label: `Poseidon hasher ${name}`, path: `/assets/${name}`, sha256: sha256(bytes), bytes: bytes.length });
}

// 4. The tree snapshot (`pnpm snapshot:web`'s gzip-compressed web snapshot), in parts.
const snapshotFile = mainnet ? join(ROOT, pinned["snapshotFile"]!) : option("--snapshot");
let snapshot = null;
const parts: { bytes: Uint8Array; digest: string }[] = [];
if (snapshotFile) {
  const bytes = new Uint8Array(await readFile(snapshotFile));
  const digest = sha256(bytes);
  if (mainnet && digest !== pinned["snapshotSha256"]) throw new Error("the snapshot is not the one mainnet-beta.json pins");
  const plain = gunzipSync(bytes);
  if (plain.subarray(0, 8).toString("latin1") !== "WEBSNAP1") throw new Error("the snapshot is not a web snapshot (pnpm snapshot:web writes one)");
  const keys = plain.readUInt32LE(72);
  const transactions = plain.readUInt32LE(76 + keys * 32);
  for (let at = 0; at < bytes.length; at += PART) {
    const part = bytes.subarray(at, at + PART);
    parts.push({ bytes: part, digest: sha256(part) });
  }
  snapshot = { sha256: digest, bytes: bytes.length, transactions, parts: parts.map((part, index) => ({ label: `tree snapshot part ${index + 1} of ${parts.length}`, path: `/pinned/${part.digest}`, sha256: part.digest, bytes: part.bytes.length })) };
}

// 4b. The version 2 snapshot (scripts/websnapshot-v2.ts) of the same cut: the core and the scan parts, each pinned.
// Mainnet: the files `pnpm snapshot:web` wrote, checked against mainnet-beta.json. Localnet: derived from --snapshot,
// or read from --snapshot-v2 <dir>; none with --no-snapshot-v2. B2_FAST_SYNC=0 turns off W11's fast sync (this
// snapshot, the stored state between visits and new wallets' history skip): the app then syncs as before W11.
const fastSync = process.env["B2_FAST_SYNC"] !== "0";
let snapshotV2 = null;
const v2Files: { bytes: Uint8Array; digest: string }[] = [];
if (fastSync && snapshot && !process.argv.includes("--no-snapshot-v2")) {
  let dir = mainnet ? join(ROOT, (pinned as unknown as { snapshotV2?: { dir: string } }).snapshotV2?.dir ?? "") : option("--snapshot-v2");
  if (mainnet && !(pinned as unknown as { snapshotV2?: unknown }).snapshotV2) throw new Error("mainnet-beta.json pins no version 2 snapshot (pnpm snapshot:web writes one)");
  if (!dir) {
    dir = join(ROOT, ".cache", "web-build", "snapshot-v2-localnet");
    await rm(dir, { recursive: true, force: true });
    const derived = spawnSync(process.execPath, ["--experimental-transform-types", "--no-warnings", "--import", join(ROOT, "scripts", "resolve-ts.mjs"), join(ROOT, "scripts", "websnapshot-v2.ts"), snapshotFile!, dir], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
    if (derived.status !== 0) throw new Error("the version 2 snapshot could not be derived");
  }
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as { listed: number; core: { name: string; sha256: string }; parts: { name: string; sha256: string; from: number; to: number }[] };
  const pins = mainnet ? (pinned as unknown as { snapshotV2: { core: string; parts: string[] } }).snapshotV2 : undefined;
  if (pins && (pins.core !== manifest.core.sha256 || pins.parts.join() !== manifest.parts.map((part) => part.sha256).join())) throw new Error("the version 2 snapshot is not the one mainnet-beta.json pins");
  const read = async (file: { name: string; sha256: string }) => {
    const bytes = new Uint8Array(await readFile(join(dir, file.name)));
    const digest = sha256(bytes);
    if (digest !== file.sha256) throw new Error(`${file.name} is not the file its manifest names`);
    v2Files.push({ bytes, digest });
    return { path: `/pinned/${digest}`, sha256: digest, bytes: bytes.length };
  };
  snapshotV2 = {
    listed: manifest.listed,
    core: { label: "tree state (version 2 snapshot)", ...(await read(manifest.core)) },
    parts: await Promise.all(manifest.parts.map(async (part, index) => ({ label: `scan data part ${index + 1} of ${manifest.parts.length}`, from: part.from, to: part.to, ...(await read(part)) }))),
  };
}

// 5. The config every pin is part of.
const localnetVault = /export const VAULT_PROGRAM_ID = address\("([1-9A-HJ-NP-Za-km-z]{32,44})"\)/.exec(await readFile(join(ROOT, "packages", "core", "src", "vault", "vault.ts"), "utf8"))?.[1];
if (!mainnet && !localnetVault) throw new Error("no VAULT_PROGRAM_ID in packages/core/src/vault/vault.ts");
const rpsSetting = await secretSetting("B2_WEB_RPC_RPS");
const rpcRps = rpsSetting === undefined || rpsSetting === "" ? DEFAULT_RPC_RPS : Number(rpsSetting);
if (!Number.isFinite(rpcRps) || rpcRps <= 0 || rpcRps > 1000) throw new Error("B2_WEB_RPC_RPS must be a number of requests per second above 0");
const limits = /minMove: ([\d_]+)n, maxMove: ([\d_]+)n/.exec(await readFile(join(ROOT, "packages", "settlement-client", "src", "protocol.ts"), "utf8"));
if (!limits) throw new Error("no LIMITS in packages/settlement-client/src/protocol.ts");
const moveLimits = { min: limits[1]!.replaceAll("_", ""), max: limits[2]!.replaceAll("_", "") };
const config = {
  network,
  version: (JSON.parse(await readFile(join(APP, "package.json"), "utf8")) as { version: string }).version,
  genesisHash: mainnet ? pinned["genesisHash"]! : null,
  defaultRpcUrl,
  relayUrl,
  vaultProgramId: mainnet ? pinned["vaultProgramId"]! : localnetVault!,
  vaultState: mainnet ? pinned["vaultState"]! : null,
  vaultUniversal: mainnet ? (pinned as Record<string, unknown>)["vaultUniversal"] === true : true,
  rpcIntervalMs: mainnet ? Math.ceil(1000 / rpcRps) : option("--rpc-rps") ? Math.ceil(1000 / Number(option("--rpc-rps"))) : 0,
  vault,
  vaultWasmSha256,
  poolRuntime,
  poolRuntimeBytes,
  poolKeyBase,
  poolKeys,
  hasher,
  snapshot,
  snapshotV2,
  sendPrivately,
  exitRpcUrl,
  entryMm,
  exitMm,
  moveLimits,
  connectWallet: !mainnet && process.env["B2_CONNECT_WALLET"] === "1",
  exposeBridge: process.env["B2_EXPOSE_BRIDGE"] === "1" || (!mainnet && process.env["B2_EXPOSE_BRIDGE"] !== "0"),
};

/**
 * What the page may fetch: the site itself (the pinned files and the delta feed under /feed/),
 * the RPC, the relay and, with Send privately on, the exit RPC and both market makers. Localnet
 * keeps the loopback defaults of src/headers.ts.
 */
const connectSources = mainnet ? [...new Set(["'self'", ...[defaultRpcUrl, config.relayUrl, ...(sendPrivately ? [exitRpcUrl, entryMm, exitMm] : [])].map((url) => new URL(url).origin)])] : undefined;

// 6. The page.
say("bundling the page");
process.env["B2_WEB_BUILD"] = JSON.stringify(config);
process.env["B2_WEB_WASM_DIR"] = wasmDir;
process.env["B2_WEB_RUNTIME_DIR"] = runtimeDir;
process.env["B2_WEB_OUT"] = OUT;
await build({ configFile: join(APP, "vite.config.ts") });
for (const { from, to } of copies) {
  await mkdir(join(OUT, to, ".."), { recursive: true });
  await copyFile(from, join(OUT, to));
}
for (const part of [...parts, ...v2Files]) await writeFile(join(OUT, "pinned", part.digest), part.bytes);
// The fonts' licences, as the desktop app bundles them.
const fontsDir = join(ROOT, "apps", "desktop", "src", "renderer", "public", "fonts");
await mkdir(join(OUT, "fonts"), { recursive: true });
for (const name of (await readdir(fontsDir)).filter((entry) => entry.endsWith(".txt"))) await copyFile(join(fontsDir, name), join(OUT, "fonts", name));

// 7. Hosting: headers for every response (src/headers.ts), single-page routing.
await writeFile(
  join(OUT, "_headers"),
  [
    "/*",
    ...siteHeaders(network, connectSources).map(([name, value]) => `  ${name}: ${value}`),
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "/pinned/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n"),
);
await writeFile(join(OUT, "_redirects"), "/*    /index.html    200\n");
await writeFile(join(OUT, "favicon.svg"), await readFile(join(APP, "favicon.svg")));

// 8. Checks on the output.
const files: { path: string; bytes: number }[] = [];
const walk = async (dir: string) => {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path);
    else files.push({ path: relative(OUT, path), bytes: (await stat(path)).size });
  }
};
await walk(OUT);
const tooBig = files.filter((file) => file.bytes > MAX_FILE);
if (tooBig.length > 0) throw new Error(`files above 25 MiB: ${tooBig.map((file) => file.path).join(", ")}`);
for (const [kind, digest] of Object.entries(poolRuntime)) {
  const copiesOf = [];
  for (const file of files.filter((entry) => entry.path.endsWith(".wasm"))) if (sha256(await readFile(join(OUT, file.path))) === digest) copiesOf.push(file.path);
  if (copiesOf.length !== 1) throw new Error(`the ${kind} pool runtime is in the output ${copiesOf.length} times`);
}
const total = files.reduce((sum, file) => sum + file.bytes, 0);
say(`${network} build in ${relative(ROOT, OUT)}: ${files.length} files, ${(total / 1048576).toFixed(1)} MiB${snapshot ? ` (snapshot ${(snapshot.bytes / 1048576).toFixed(1)} MiB in ${parts.length} parts)` : ""}`);
