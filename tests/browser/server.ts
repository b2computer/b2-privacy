import { readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { extname, join, normalize } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
  ".xbc": "application/octet-stream",
};

export interface PageServer {
  readonly url: string;
  /** Every file served: path and bytes sent. */
  readonly served: { path: string; bytes: number }[];
  close(): Promise<void>;
}

/**
 * Serves `dir` (web/dist) on 127.0.0.1. With `isolated`, every response
 * carries the headers that make the page cross-origin isolated (COOP
 * same-origin, COEP require-corp), which SharedArrayBuffer and so wasm
 * threads need; the validator and the prover already answer with CORS
 * headers, which COEP accepts for CORS requests. `mounts` maps a path
 * prefix (e.g. `/fixtures/`) to another directory.
 */
export async function servePage(dir: string, options: Readonly<{ isolated?: boolean; mounts?: Readonly<Record<string, string>> }> = {}): Promise<PageServer> {
  const served: { path: string; bytes: number }[] = [];
  const server: Server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname)).replace(/^(\.\.[/\\])+/, "");
    const mount = Object.entries(options.mounts ?? {}).find(([prefix]) => path.startsWith(prefix));
    const base = mount ? mount[1] : dir;
    const file = mount ? join(base, path.slice(mount[0].length)) : join(dir, path === "/" ? "index.html" : path);
    const headers: Record<string, string> = options.isolated ? { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" } : {};
    try {
      if (!file.startsWith(base) || !(await stat(file)).isFile()) throw new Error("not found");
      const body = await readFile(file);
      served.push({ path, bytes: body.length });
      response.writeHead(200, { ...headers, "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      response.end(body);
    } catch {
      response.writeHead(404, headers);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    served,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
