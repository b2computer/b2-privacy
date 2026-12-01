// Packages the built app (scripts/build.ts) as an unsigned bundle for this
// operating system into apps/desktop/out/, with both provers inside:
// Resources/bin/vault-prover, Resources/bin/pool-prover, the vault circuits'
// artifacts (Resources/zk/) and the pool's proving keys (Resources/proving-keys/).
// No code signing, no automatic updates. Electron's framework ships byte-identical
// to the pinned electron package (the packager's ad hoc re-signing is undone and
// only the outer app is sealed again), and packaging fails if any upstream
// artifact listed in scripts/anon-exceptions.json differs from its pinned sha256.
//
//   pnpm --filter b2-desktop package

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { packager } from "@electron/packager";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const STAGE = join(APP, "stage");
const HOME = process.env["HOME"] ?? "";
/** The mainnet beta keeps transfer1 and transfer2; localnet runs vault_universal. */
const BETA_CIRCUITS = ["deposit", "release", "transfer1", "transfer2", "shield", "unshield"];
const LOCALNET_CIRCUITS = ["deposit", "release", "vault_universal", "shield", "unshield"];
const POOL_KEYS = ["transfer_confidential_1_2.key", "transfer_confidential_1_4.key", "transfer_confidential_2_2.key", "transfer_confidential_2_4.key"];
const platform = `${process.platform}-${process.arch === "x64" ? "x64" : process.arch}`;
const POOL_PROVER = join(HOME, ".config", "zolana", "cache", "cli-v0.10.0", `prover-${platform}-cli-v0.10.0`);

await rm(STAGE, { recursive: true, force: true });
const app = join(STAGE, "app");
const resources = join(STAGE, "resources");
await mkdir(app, { recursive: true });
await cp(join(APP, "dist"), join(app, "dist"), { recursive: true });
const electronVersion = (JSON.parse(await readFile(join(APP, "node_modules", "electron", "package.json"), "utf8")) as { version: string }).version;
const appVersion = (JSON.parse(await readFile(join(APP, "package.json"), "utf8")) as { version: string }).version;
await writeFile(join(app, "package.json"), `${JSON.stringify({ name: "b2", productName: "B2", version: appVersion, private: true, type: "module", main: "dist/main/main.js" }, null, 2)}\n`);

// B2_NETWORK=mainnet-beta (as for scripts/build.ts): the helper built for the
// mainnet-beta program and the keys of docs/SETUP.md (B2_MAINNET_KEYS), by
// scripts/build-mainnet-vault.sh; localnet: the build-vault.sh ones.
const mainnet = process.env["B2_NETWORK"] === "mainnet-beta";
const CIRCUITS = mainnet ? BETA_CIRCUITS : LOCALNET_CIRCUITS;
const vaultProver = mainnet ? join(ROOT, "programs", "vault", "target", "mainnet", "vault-prover-mainnet") : join(ROOT, "programs", "vault", "target", "release", "vault-prover");
const zk = mainnet ? (process.env["B2_MAINNET_KEYS"] ?? join(ROOT, ".cache", "mainnet", "zk", "vault-program-v2")) : join(ROOT, "programs", "vault", "target", "zk", "vault-program");
await mkdir(join(resources, "bin"), { recursive: true });
await copyFile(vaultProver, join(resources, "bin", "vault-prover"));
await copyFile(POOL_PROVER, join(resources, "bin", "pool-prover"));
for (const circuit of CIRCUITS) {
  const from = join(zk, circuit);
  await mkdir(join(resources, "zk", circuit), { recursive: true });
  for (const file of ["circuit.xbc", "pk.bin", "vk.bin"]) await copyFile(join(from, file), join(resources, "zk", circuit, file));
}
await mkdir(join(resources, "proving-keys"), { recursive: true });
for (const key of POOL_KEYS) await copyFile(join(HOME, ".config", "zolana", "proving-keys", key), join(resources, "proving-keys", key));

const [out] = await packager({
  dir: app,
  out: join(APP, "out"),
  overwrite: true,
  asar: true,
  name: "B2",
  appBundleId: "local.b2.desktop",
  appVersion,
  buildVersion: appVersion,
  electronVersion,
  platform: process.platform as "darwin" | "linux" | "win32",
  arch: process.arch as "arm64" | "x64",
  extraResource: [join(resources, "bin"), join(resources, "zk"), join(resources, "proving-keys")],
  prune: false,
});
const bundle = join(out!, "B2.app");
if (process.platform === "darwin") {
  const framework = join("Contents", "Frameworks", "Electron Framework.framework");
  await rm(join(bundle, framework), { recursive: true, force: true });
  await cp(join(APP, "node_modules", "electron", "dist", "Electron.app", framework), join(bundle, framework), { recursive: true, verbatimSymlinks: true });
  execFileSync("codesign", ["--force", "--sign", "-", bundle], { stdio: "ignore" });
}

const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
const pinned = JSON.parse(await readFile(join(ROOT, "scripts", "anon-exceptions.json"), "utf8")) as { userRootPathFiles: { file: string; sha256: string }[]; emailExemptFiles: { file?: string; sha256?: string }[] };
for (const entry of [...pinned.userRootPathFiles, ...pinned.emailExemptFiles]) {
  if (!entry.file || !entry.sha256) continue;
  const inside = entry.file.replace(/^B2\.app\//, "");
  // A member of app.asar is checked as staged: the packager stores it unchanged.
  const [, member] = inside.split("Contents/Resources/app.asar/");
  const actual = await sha256(member === undefined ? join(bundle, inside) : join(app, member));
  if (actual !== entry.sha256) throw new Error(`${entry.file} differs from its pinned upstream sha256`);
}
console.log(`packaged ${relative(ROOT, out!)}`);
