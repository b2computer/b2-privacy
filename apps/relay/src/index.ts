// B2 fee relay. GET /v1/info and POST /v1/submit, nothing else. Browsers may
// call it only from the web wallet's origins (ALLOWED_ORIGINS); a request with
// any other Origin gets no CORS header, and one without an Origin (the desktop
// app) is answered exactly as before. It logs nothing and keeps only the
// Ledger's state (ledger.ts).
//
// Stopgap limits, until transfers pay the relay (each set by an env var):
// below RELAY_MIN_BALANCE_LAMPORTS in the fee payer's account, or with
// RELAY_DAILY_CAP_LAMPORTS of fees reserved in the last 24 hours, a submission
// is refused with 503 {"error":"relay_unavailable"}; past
// RELAY_IP_LIMIT_PER_HOUR submissions from one client address in an hour,
// with 429 {"error":"rate_limited"}. A client address is hashed with the
// per-deploy secret RELAY_IP_SALT before it reaches storage; without the salt
// every submission is refused.

import { isAddress } from "@solana/kit";
import { feePayerFrom } from "./keypair.ts";
import { Ledger } from "./ledger.ts";
import { balance, sendTransaction, simulatedCost } from "./rpc.ts";
import { isAllowed, MAX_TRANSACTION_BYTES, parseSubmission, signSubmission, unsignedWire } from "./tx.ts";
import type { Env } from "./types.ts";

export { Ledger };

export type ErrorCode = "BAD_TX" | "NOT_ALLOWED" | "TOO_EXPENSIVE" | "rate_limited" | "relay_unavailable" | "SEND_FAILED";

const STATUS: Record<ErrorCode, number> = {
  BAD_TX: 400,
  NOT_ALLOWED: 403,
  TOO_EXPENSIVE: 422,
  rate_limited: 429,
  relay_unavailable: 503,
  SEND_FAILED: 502,
};

export const LIMIT_DEFAULTS = {
  MAX_COST_LAMPORTS: 10_000_000n,
  RELAY_MIN_BALANCE_LAMPORTS: 10_000_000n,
  RELAY_DAILY_CAP_LAMPORTS: 50_000_000n,
  RELAY_IP_LIMIT_PER_HOUR: 20n,
} as const;
/** Base64 of the largest transaction plus room for the JSON around it. */
const MAX_BODY_BYTES = Math.ceil(MAX_TRANSACTION_BYTES / 3) * 4 + 1024;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (code: ErrorCode) => json(STATUS[code], { error: code });

function setting(env: Env, name: keyof typeof LIMIT_DEFAULTS): bigint {
  const raw = env[name]?.trim();
  if (!raw) return LIMIT_DEFAULTS[name];
  if (!/^\d{1,18}$/.test(raw)) throw new Error(`${name} is not a whole number`);
  return BigInt(raw);
}

/** The rate-limit key: an IPv4 address, or the /64 prefix of an IPv6 address. */
export function rateKey(address: string | null): string {
  if (!address) return "unknown";
  if (!address.includes(":")) return address;
  const [head = "", tail = ""] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = address.includes("::") ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

async function ledger(env: Env, path: string, body: unknown): Promise<{ ok: boolean; bucket?: number }> {
  const stub = env.LEDGER.get(env.LEDGER.idFromName("ledger"));
  const response = await stub.fetch(`https://ledger${path}`, { method: "POST", body: JSON.stringify(body) });
  return (await response.json()) as { ok: boolean; bucket?: number };
}

/** The rate-limit key as stored: SHA-256 of the per-deploy salt and the client's address (or /64), in hex. */
export async function hashedAddress(salt: string, address: string | null): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}\n${rateKey(address)}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return undefined;
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY_BYTES) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

async function info(env: Env): Promise<Response> {
  const feePayer = await feePayerFrom(env.RELAY_KEYPAIR);
  if (!feePayer) return json(503, { error: "NOT_CONFIGURED" });
  return json(200, { feePayer: feePayer.address, maxCostLamports: Number(setting(env, "MAX_COST_LAMPORTS")) });
}

async function submit(request: Request, env: Env): Promise<Response> {
  const vault = env.VAULT_PROGRAM_ID?.trim() ?? "";
  if (!vault || !isAddress(vault)) return refuse("NOT_ALLOWED");
  const maxCost = setting(env, "MAX_COST_LAMPORTS");
  const floor = setting(env, "RELAY_MIN_BALANCE_LAMPORTS");
  const cap = setting(env, "RELAY_DAILY_CAP_LAMPORTS");
  const limit = setting(env, "RELAY_IP_LIMIT_PER_HOUR");
  const salt = env.RELAY_IP_SALT?.trim();
  if (!salt) return refuse("relay_unavailable");
  const feePayer = await feePayerFrom(env.RELAY_KEYPAIR);
  const rpc = env.RPC_URL?.trim();
  if (!feePayer || !rpc) return refuse("SEND_FAILED");

  const submission = parseSubmission(await readBody(request), feePayer.address);
  if (!submission) return refuse("BAD_TX");
  if (!isAllowed(submission, vault)) return refuse("NOT_ALLOWED");
  if (!(await ledger(env, "/rate", { key: await hashedAddress(salt, request.headers.get("cf-connecting-ip")), limit: Number(limit) })).ok) return refuse("rate_limited");

  const funds = await balance(rpc, feePayer.address).catch(() => undefined);
  if (funds === undefined) return refuse("SEND_FAILED");
  if (funds < floor) return refuse("relay_unavailable");
  const cost = await simulatedCost(rpc, unsignedWire(submission), feePayer.address).catch(() => undefined);
  if (cost === undefined) return refuse("SEND_FAILED");
  if (cost > maxCost) return refuse("TOO_EXPENSIVE");
  const charged = cost > 0n ? cost : 0n;
  const reserved = await ledger(env, "/reserve", { lamports: charged.toString(), cap: cap.toString() });
  if (!reserved.ok) return refuse("relay_unavailable");

  const signed = await signSubmission(submission, feePayer.privateKey, feePayer.address);
  try {
    await sendTransaction(rpc, signed.wire);
  } catch {
    await ledger(env, "/refund", { lamports: charged.toString(), bucket: reserved.bucket });
    return refuse("SEND_FAILED");
  }
  return json(200, { signature: signed.signature });
}

/** The web wallet's origins: the app, its Pages address, and the local development server. */
export const ALLOWED_ORIGINS: ReadonlySet<string> = new Set(["https://app.b2privacy.org", "http://127.0.0.1:5173", "http://localhost:5173"]);

/** The response, with the CORS headers when the request came from an allowed origin; otherwise unchanged. */
function withCors(response: Response, origin: string | null): Response {
  if (origin === null || !ALLOWED_ORIGINS.has(origin)) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.append("vary", "Origin");
  return new Response(response.body, { status: response.status, headers });
}

async function route(request: Request, env: Env, path: string): Promise<Response> {
  try {
    if (path === "/v1/info") return request.method === "GET" ? await info(env) : json(405, { error: "METHOD_NOT_ALLOWED" });
    if (path === "/v1/submit") return request.method === "POST" ? await submit(request, env) : json(405, { error: "METHOD_NOT_ALLOWED" });
    return json(404, { error: "NOT_FOUND" });
  } catch {
    // Nothing is logged: an error could carry the request or the RPC's URL.
    return json(500, { error: "SEND_FAILED" });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    const origin = request.headers.get("origin");
    // A browser's preflight for POST /v1/submit (JSON), from an allowed origin only.
    if (request.method === "OPTIONS" && origin !== null && ALLOWED_ORIGINS.has(origin) && (path === "/v1/info" || path === "/v1/submit")) {
      return new Response(null, {
        status: 204,
        headers: { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400", vary: "Origin" },
      });
    }
    return withCors(await route(request, env, path), origin);
  },
};
