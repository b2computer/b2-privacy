import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

/**
 * The web wallet, built by scripts/build.ts, which sets B2_WEB_BUILD (the
 * config with every pin), B2_WEB_WASM_DIR (the vault helper as WebAssembly
 * for the network), B2_WEB_RUNTIME_DIR (the pool prover's runtimes) and B2_WEB_OUT.
 */
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: build with \`pnpm build:web\``);
  return value;
};

/** The address the mainnet web wallet is published at. */
const CANONICAL = "https://app.b2privacy.org/";

/** The desktop app's screens and copy, as the web wallet's page. */
function desktopScreens(): Plugin {
  const edits: [string | RegExp, string][] = [
    [/\s*<meta http-equiv="Content-Security-Policy"[^>]*>/, ""],
    [/\s*<link rel="stylesheet" href="\.\/fonts\/fonts\.css"[^>]*>/, ""],
    [/\s*<link rel="stylesheet" href="\.\/styles\.css" \/>/, ""],
    ['<script type="module" src="./renderer.ts"></script>', '<script type="module" src="/src/boot.ts"></script>'],
    ["Your keys never leave this Mac.", "Your keys never leave this device."],
    ["No wallet on this computer yet.", "No wallet on this device yet."],
  ];
  return {
    name: "b2-desktop-screens",
    transformIndexHtml: {
      order: "pre",
      async handler() {
        let html = await readFile(here("../desktop/src/renderer/index.html"), "utf8");
        for (const [from, to] of edits) {
          const next = html.replace(from, to);
          if (next === html) throw new Error(`the desktop page no longer has ${String(from)}`);
          html = next;
        }
        if (/\bMac\b|this computer/.test(html)) throw new Error("the page still names the Mac or the computer");
        // The mainnet site's one address, for search engines and link previews (not a resource the page loads).
        if ((JSON.parse(required("B2_WEB_BUILD")) as { network: string }).network === "mainnet-beta") {
          html = html.replace("</head>", `    <link rel="canonical" href="${CANONICAL}" />\n    <meta property="og:url" content="${CANONICAL}" />\n  </head>`);
        }
        return html;
      },
    },
  };
}

export default defineConfig({
  root: here("."),
  publicDir: false,
  plugins: [
    desktopScreens(),
    // The favicon: a file of its own (scripts/build.ts copies favicon.svg), linked after Vite's asset step so it is not inlined as a data: URI the CSP refuses.
    { name: "b2-favicon", transformIndexHtml: { order: "post", handler: (html: string) => html.replace("</head>", `    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />\n  </head>`) } },
  ],
  define: { "process.env": "{}", __B2_WEB__: required("B2_WEB_BUILD") },
  resolve: {
    alias: [
      { find: /^node:(child_process|url|path|fs\/promises|dns\/promises)$/, replacement: here("src/shims/node.ts") },
      { find: /^b2-core$/, replacement: here("../../packages/core/src/index.ts") },
      { find: /^b2-settlement-client$/, replacement: here("../../packages/settlement-client/src/index.ts") },
      { find: /^b2-settlement-crypto$/, replacement: here("../../packages/settlement-crypto/src/index.ts") },
      { find: /^@b2-vault-wasm\//, replacement: `${required("B2_WEB_WASM_DIR")}/` },
      { find: /^@spr-runtime\//, replacement: `${required("B2_WEB_RUNTIME_DIR")}/` },
    ],
  },
  worker: { format: "es" },
  build: {
    outDir: required("B2_WEB_OUT"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    assetsInlineLimit: 0,
    chunkSizeWarningLimit: 8192,
  },
  logLevel: "warn",
});
