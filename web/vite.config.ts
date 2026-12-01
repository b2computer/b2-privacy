import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const shim = fileURLToPath(new URL("src/shims/node.ts", import.meta.url));

/** The test page: b2-core bundled for the browser, with the vault helper as WebAssembly. */
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: "public",
  define: { "process.env": "{}" },
  resolve: {
    alias: [
      { find: /^node:(child_process|url|path|fs\/promises|dns\/promises)$/, replacement: shim },
      { find: /^b2-core$/, replacement: fileURLToPath(new URL("../packages/core/src/index.ts", import.meta.url)) },
    ],
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    // No inline data URLs: every file the page loads is its own request, so the logs show each download.
    assetsInlineLimit: 0,
  },
  logLevel: "warn",
});
