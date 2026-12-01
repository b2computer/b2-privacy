// The delta feed, from the b2-feed R2 bucket, on the app's own origin: the
// manifest (cached a minute) and immutable chunks. Every response carries the
// site's headers (COOP, COEP, CSP), which Pages does not add to a Function's.
// A request's path is all it reads: no query, cookie or header.

import { siteHeaders } from "../../src/headers.ts";

interface Env {
  readonly FEED: { get(key: string): Promise<{ body: ReadableStream; size: number } | null> };
}

const CHUNK = /^chunks\/\d+-\d+\.bin\.gz$/;

function answer(status: number, body: ReadableStream | null, extra: Record<string, string>): Response {
  const headers = new Headers(siteHeaders("mainnet-beta"));
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return new Response(body, { status, headers });
}

export const onRequestGet = async (context: { params: { path?: string | string[] }; env: Env }): Promise<Response> => {
  const path = [context.params.path ?? []].flat().join("/");
  const manifest = path === "manifest.json";
  if (!manifest && !CHUNK.test(path)) return answer(404, null, { "Cache-Control": "no-store" });
  const object = await context.env.FEED.get(`feed/${path}`);
  if (!object) return answer(404, null, { "Cache-Control": "no-store" });
  return answer(200, object.body, manifest ? { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" } : { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable", "Content-Length": String(object.size) });
};
