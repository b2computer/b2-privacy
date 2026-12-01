// CORS of the relay, on its fetch handler directly (no wrangler, no network):
//
//   pnpm --filter b2-relay exec vitest run --config vitest.config.ts tests/cors.test.ts
//
// The web wallet's origins get the CORS headers; any other Origin gets none;
// a request without an Origin (the desktop app) is answered exactly as before.

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import worker, { ALLOWED_ORIGINS } from "../src/index.ts";
import type { Env } from "../src/types.ts";

const { privateKey } = generateKeyPairSync("ed25519");
const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
const secret = [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
const env = {
  RELAY_KEYPAIR: JSON.stringify(secret),
  RPC_URL: "http://127.0.0.1:9",
  VAULT_PROGRAM_ID: "793brjEpE1QmwpK9FxuxNfVdNEzmEdii4ao7FBZ12TPE",
  LEDGER: { idFromName: () => ({ toString: () => "ledger" }), get: () => ({ fetch: async () => new Response(JSON.stringify({ ok: true })) }) },
} as unknown as Env;

const ALLOWED = ["https://app.b2privacy.org", "http://127.0.0.1:5173", "http://localhost:5173"];
const call = (method: string, path: string, origin?: string, body?: string) =>
  worker.fetch(new Request(`https://b2-relay.example${path}`, { method, headers: { ...(origin ? { origin } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body } : {}) }), env);
const headerNames = (response: Response) => [...response.headers.keys()].sort();

describe("relay CORS", () => {
  it("allows exactly the web wallet's origins", () => {
    expect([...ALLOWED_ORIGINS].sort()).toEqual([...ALLOWED].sort());
  });

  it("an allowed Origin gets the CORS headers on GET /v1/info, POST /v1/submit and the preflight", async () => {
    for (const origin of ALLOWED) {
      const info = await call("GET", "/v1/info", origin);
      expect(info.status).toBe(200);
      expect(info.headers.get("access-control-allow-origin")).toBe(origin);
      expect(info.headers.get("vary")).toBe("Origin");
      const submit = await call("POST", "/v1/submit", origin, "{}");
      expect(submit.status).toBe(400);
      expect(submit.headers.get("access-control-allow-origin")).toBe(origin);
      const preflight = await call("OPTIONS", "/v1/submit", origin);
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
      expect(preflight.headers.get("access-control-allow-methods")).toBe("GET, POST");
      expect(preflight.headers.get("access-control-allow-headers")).toBe("content-type");
    }
  });

  it("any other Origin gets no CORS header, and the same answer as no Origin", async () => {
    for (const origin of ["https://evil.example", "https://app.b2privacy.org.evil.example", "http://app.b2privacy.org", "null", "http://127.0.0.1:5174"]) {
      for (const [method, path, body] of [["GET", "/v1/info", undefined], ["POST", "/v1/submit", "{}"], ["OPTIONS", "/v1/submit", undefined], ["OPTIONS", "/v1/info", undefined]] as const) {
        const response = await call(method, path, origin, body);
        const plain = await call(method, path, undefined, body);
        expect([...response.headers.keys()].some((name) => name.startsWith("access-control-")), `${origin} ${method} ${path}`).toBe(false);
        expect(response.status).toBe(plain.status);
        expect(headerNames(response)).toEqual(headerNames(plain));
      }
    }
  });

  it("without an Origin (the desktop app): the same statuses, headers and bodies as before", async () => {
    const info = await call("GET", "/v1/info");
    expect(info.status).toBe(200);
    expect(headerNames(info)).toEqual(["cache-control", "content-type"]);
    expect(Object.keys((await info.json()) as object).sort()).toEqual(["feePayer", "maxCostLamports"]);
    const submit = await call("POST", "/v1/submit", undefined, "{}");
    expect(submit.status).toBe(400);
    expect(headerNames(submit)).toEqual(["cache-control", "content-type"]);
    expect(await submit.json()).toEqual({ error: "BAD_TX" });
    const preflight = await call("OPTIONS", "/v1/submit");
    expect(preflight.status).toBe(405);
    expect(headerNames(preflight)).toEqual(["cache-control", "content-type"]);
    expect((await call("GET", "/nothing")).status).toBe(404);
  });
});
