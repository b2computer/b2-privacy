import { readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { extname, join, normalize } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
};

export interface Served {
  readonly url: string;
  close(): Promise<void>;
}

/** The headers `_headers` gives every path (its "/*" block). */
export async function headersFor(dir: string): Promise<Record<string, string>> {
  const lines = (await readFile(join(dir, "_headers"), "utf8")).split("\n");
  const headers: Record<string, string> = {};
  let inAll = false;
  for (const line of lines) {
    if (!line.startsWith(" ")) inAll = line.trim() === "/*";
    else if (inAll) {
      const at = line.indexOf(":");
      headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
    }
  }
  return headers;
}

/**
 * The built app as Cloudflare Pages serves it: every response with the
 * `_headers` "/*" block, files by path, anything else index.html (`_redirects`).
 * `isolation: false` drops COOP and COEP, as a host without them would.
 */
export async function serveApp(dir: string, options: { port: number; host?: string; isolation?: boolean }): Promise<Served> {
  const headers = await headersFor(dir);
  if (options.isolation === false) {
    delete headers["cross-origin-opener-policy"];
    delete headers["cross-origin-embedder-policy"];
  }
  const server: Server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname)).replace(/^(\.\.[/\\])+/, "");
    let file = join(dir, path === "/" ? "index.html" : path);
    const found = file.startsWith(dir) && (await stat(file).then((entry) => entry.isFile(), () => false));
    // The delta feed (the Pages Function in production): a file under /feed/, or 404.
    if (path.startsWith("/feed/") && !found) {
      response.writeHead(404, { ...headers, "cache-control": "no-store" });
      response.end();
      return;
    }
    if (!found || path.startsWith("/_")) file = join(dir, "index.html");
    const body = await readFile(file);
    response.writeHead(200, { ...headers, "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
    response.end(body);
  });
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, resolve);
  });
  return { url: `http://${host}:${options.port}/`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
