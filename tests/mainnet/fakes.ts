// Loopback stand-ins for the mainnet build's network peers: a JSON-RPC
// endpoint, the fee relay (its exact API) and a file server. Each keeps every
// request it got.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { getBase58Decoder, getBase58Encoder, getBase64Encoder, getTransactionDecoder, signBytes, type KeyPairSigner } from "@solana/kit";

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

export interface FakeServer {
  readonly url: string;
  readonly requests: Seen[];
  close(): Promise<void>;
}

type Reply = { status?: number; json?: unknown; bytes?: Uint8Array };

export async function fakeServer(handle: (request: Seen) => Reply | Promise<Reply>): Promise<FakeServer> {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const seen = { method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") };
      requests.push(seen);
      const reply = await handle(seen);
      res.statusCode = reply.status ?? 200;
      if (reply.bytes) {
        res.setHeader("content-type", "application/octet-stream");
        res.end(Buffer.from(reply.bytes));
      } else {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(reply.json ?? {}));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

const base58 = getBase58Decoder();
const rpcMethod = (seen: Seen): string => {
  try {
    return (JSON.parse(seen.body) as { method?: string }).method ?? "";
  } catch {
    return "";
  }
};

/** A JSON-RPC endpoint that answers the reads a send needs and confirms anything sent. */
export async function fakeRpc(genesisHash = MAINNET_GENESIS): Promise<FakeServer & { methods(): string[] }> {
  const blockhash = base58.decode(randomBytes(32));
  const server = await fakeServer((seen) => {
    const { id, method, params } = JSON.parse(seen.body || "{}") as { id?: number; method?: string; params?: unknown[] };
    const result = (value: unknown) => ({ json: { jsonrpc: "2.0", id, result: value } });
    switch (method) {
      case "getGenesisHash":
        return result(genesisHash);
      case "getHealth":
        return result("ok");
      case "getLatestBlockhash":
        return result({ context: { slot: 100 }, value: { blockhash, lastValidBlockHeight: 1_000 } });
      case "getBlockHeight":
        return result(900);
      case "sendTransaction": {
        const wire = getBase64Encoder().encode((params?.[0] as string) ?? "");
        const first = Object.values(getTransactionDecoder().decode(wire).signatures)[0];
        return result(first ? base58.decode(first) : "");
      }
      case "getSignatureStatuses":
        return result({ context: { slot: 101 }, value: ((params?.[0] as string[]) ?? []).map(() => ({ slot: 101, confirmations: 1, err: null, confirmationStatus: "confirmed" })) });
      default:
        return { status: 400, json: { jsonrpc: "2.0", id, error: { code: -32601, message: `fake RPC: ${method}` } } };
    }
  });
  return Object.assign(server, { methods: () => server.requests.map(rpcMethod) });
}

/** The relay's status for each error code (any 4xx/5xx is allowed by the contract). */
export const RELAY_STATUS: Record<string, number> = {
  rate_limited: 429,
  relay_unavailable: 503,
  BAD_TX: 400,
  NOT_ALLOWED: 403,
  TOO_EXPENSIVE: 422,
  RATE_LIMITED: 429,
  BUDGET_EXHAUSTED: 503,
  SEND_FAILED: 502,
};

/**
 * The fee relay: `GET /v1/info`, and `POST /v1/submit`, which signs the
 * posted message as fee payer (or answers with `fail`'s error code).
 */
/** `fail`: refuse every submission with that code, or only the first `failTimes` of them. */
export async function fakeRelay(feePayer: KeyPairSigner, options: { fail?: string; failTimes?: number; signOther?: boolean } = {}): Promise<FakeServer> {
  let submits = 0;
  return fakeServer(async (seen) => {
    if (seen.method === "GET" && seen.path === "/v1/info") return { json: { feePayer: feePayer.address, maxCostLamports: 50_000 } };
    if (seen.method === "POST" && seen.path === "/v1/submit") {
      submits++;
      if (options.fail && (options.failTimes === undefined || submits <= options.failTimes)) return { status: RELAY_STATUS[options.fail] ?? 500, json: { error: options.fail } };
      const { transaction } = JSON.parse(seen.body) as { transaction: string };
      const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(transaction));
      const signed = options.signOther ? new Uint8Array(messageBytes.length).fill(7) : new Uint8Array(messageBytes);
      const signature = await signBytes(feePayer.keyPair.privateKey, signed);
      return { json: { signature: base58.decode(signature) } };
    }
    return { status: 404, json: { error: "BAD_TX" } };
  });
}

/** Serves `bytes` at any path. */
export function fakeFiles(bytes: () => Uint8Array): Promise<FakeServer> {
  return fakeServer(() => ({ bytes: bytes() }));
}

export const base58Bytes = (text: string): Uint8Array => new Uint8Array(getBase58Encoder().encode(text));
