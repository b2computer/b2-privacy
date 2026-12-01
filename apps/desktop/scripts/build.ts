// Builds the desktop app into apps/desktop/dist/: the main process (b2-core
// bundled in, Electron and Node's modules left out), the sandboxed preload
// (CommonJS), and the renderer (plain HTML and one script).
//
//   pnpm --filter b2-desktop build
//   B2_NETWORK=mainnet-beta B2_RELAY_URL=… B2_DOWNLOAD_BASE=… pnpm --filter b2-desktop build
//
// The network is the only difference between the two builds: the main
// process gets it as `__B2_NETWORK__` (mainnet: the pinned values of
// mainnet-beta.json and the two URLs) and `__B2_LOCALNET__`.

import { builtinModules } from "node:module";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { build, type Plugin } from "vite";

const APP = new URL("..", import.meta.url).pathname;
const ROOT = join(APP, "..", "..");
const DIST = join(APP, "dist");
const CORE = join(ROOT, "packages", "core", "src", "index.ts");
const node = [...builtinModules, ...builtinModules.map((name) => `node:${name}`)];

const networkName = process.env["B2_NETWORK"] ?? "localnet";
if (networkName !== "localnet" && networkName !== "mainnet-beta") throw new Error(`B2_NETWORK must be localnet or mainnet-beta, not ${networkName}`);
const https = (name: string) => {
  const value = process.env[name] ?? "";
  if (!/^https:\/\/[^\s]+$/.test(value)) throw new Error(`${name} must be an https URL for a mainnet-beta build`);
  return value;
};
const pinned = networkName === "mainnet-beta" ? (JSON.parse(await readFile(join(APP, "mainnet-beta.json"), "utf8")) as Record<string, string | null>) : undefined;
if (pinned && !/^[0-9a-f]{64}$/.test(pinned["snapshotSha256"] ?? "")) throw new Error("mainnet-beta.json pins no snapshot sha256");
const version = (JSON.parse(await readFile(join(APP, "package.json"), "utf8")) as { version: string }).version;
// One setting for where release files live (B2_DOWNLOAD_BASE): the snapshot is <base>/B2-<version>-snapshot.json.
const downloadBase = pinned ? https("B2_DOWNLOAD_BASE").replace(/\/+$/, "") : undefined;
const network = pinned
  ? {
      network: "mainnet-beta",
      genesisHash: pinned["genesisHash"],
      relayUrl: https("B2_RELAY_URL"),
      downloadBase,
      snapshotUrl: `${downloadBase}/B2-${version}-snapshot.json`,
      snapshotSha256: pinned["snapshotSha256"],
      vaultProgramId: pinned["vaultProgramId"] ?? null,
      vaultState: pinned["vaultState"] ?? null,
      vaultUniversal: pinned["vaultUniversal"] === "true",
    }
  : { network: "localnet" };
const define = { __B2_NETWORK__: JSON.stringify(network), __B2_LOCALNET__: JSON.stringify(network.network === "localnet") };

await rm(DIST, { recursive: true, force: true });

/** A dependency's package.json is bundled with only its name and version: no author, email or repository field. */
const packageFields: Plugin = {
  name: "b2-package-fields",
  enforce: "pre",
  transform(code, id) {
    if (!id.includes("/node_modules/") || !id.endsWith("/package.json")) return undefined;
    const { name, version } = JSON.parse(code) as { name?: string; version?: string };
    return { code: JSON.stringify({ name, version }), map: null };
  },
};

await build({
  configFile: false,
  logLevel: "warn",
  plugins: [packageFields],
  define,
  resolve: { alias: { "b2-core": CORE } },
  build: {
    ssr: join(APP, "src", "main", "main.ts"),
    outDir: join(DIST, "main"),
    target: "node24",
    minify: false,
    sourcemap: false,
    emptyOutDir: true,
    rollupOptions: { external: ["electron", ...node], output: { format: "es", entryFileNames: "main.js" } },
  },
  ssr: { noExternal: true, target: "node" },
});

// The pool SDK's Poseidon loads its WebAssembly from beside the module that imports it.
const sdk = (await import("node:fs")).realpathSync(join(ROOT, "node_modules", "@heliuslabs", "spr"));
const hasher = join(sdk, "..", "..", "@lightprotocol", "hasher.rs", "dist");
for (const file of ["light_wasm_hasher_bg.wasm", "hasher_wasm_simd_bg.wasm"]) await copyFile(join(hasher, file), join(DIST, "main", file));

await build({
  configFile: false,
  logLevel: "warn",
  build: {
    outDir: join(DIST, "preload"),
    target: "node24",
    minify: false,
    emptyOutDir: true,
    lib: { entry: join(APP, "src", "preload", "preload.ts"), formats: ["cjs"], fileName: () => "preload.cjs" },
    rollupOptions: { external: ["electron"] },
  },
});

await build({
  configFile: false,
  logLevel: "warn",
  root: join(APP, "src", "renderer"),
  base: "./",
  build: { outDir: join(DIST, "renderer"), emptyOutDir: true, target: "es2022", assetsInlineLimit: 0, modulePreload: false },
});
await mkdir(join(DIST, "main"), { recursive: true });
console.log(`built ${relative(ROOT, DIST)} (${network.network})`);
