// Milestone 5 test 8's request logger, as a function for milestone 6 test 8:
// the same rules, plus the two request forms milestone 6 adds, each still
// searched for wallet values by the caller.
import { getBase58Decoder } from "@solana/kit";
import type { NetworkRequest } from "b2-core";
import { isRegistryRead } from "./registry-read.js";

const base58 = getBase58Decoder();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Every encoding a byte value could take in a request body (milestone 5's `encodings`). */
export function encodings(bytes: Uint8Array): string[] {
  const out = [hex(bytes), base58.decode(bytes), Buffer.from(bytes).toString("base64"), `[${[...bytes].join(",")}]`];
  if (bytes.length === 32) out.push(BigInt(`0x${hex(bytes)}`).toString());
  return out;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

function findKey(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findKey(entry, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    if (key in value) return (value as Record<string, unknown>)[key];
    for (const entry of Object.values(value)) {
      const found = findKey(entry, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export type RequestKind = "vault-tag query" | "chain-wide read" | "registry read" | "vault-tag raw read" | "other";

export interface ClassifiedRequest {
  readonly request: NetworkRequest;
  readonly method: string;
  readonly kind: RequestKind;
}

/**
 * Milestone 5's rules: a vault-tag query, or a chain-wide read (the tree's
 * signature listing, a listed transaction, or a request about no account).
 * Milestone 6 adds: one read of every asset registry record (`isRegistryRead`),
 * and `getTransaction` of a transaction the vault-tag query returned, which
 * history fetches for every vault-tagged transaction. Anything else is "other".
 */
export function classifyRequests(
  log: readonly NetworkRequest[],
  context: Readonly<{ vaultTagForms: readonly string[]; tree: string; listing: ReadonlySet<string>; vaultTagged: ReadonlySet<string> }>,
): ClassifiedRequest[] {
  return log.map((request) => {
    let method = new URL(request.url).pathname;
    let params: unknown;
    try {
      const body = JSON.parse(request.body) as { method?: string; params?: unknown };
      if (body.method) method = body.method;
      params = body.params;
    } catch {
      params = undefined;
    }
    let kind: RequestKind = "other";
    if (method === "getShieldedTransactionsByTags") {
      const tags = strings(findKey(params, "tags"));
      kind = tags.length > 0 && tags.every((tag) => context.vaultTagForms.includes(tag)) ? "vault-tag query" : "other";
    } else if (method === "getSignaturesForAddress") kind = strings(params)[0] === context.tree ? "chain-wide read" : "other";
    else if (method === "getShieldedTransactionsBySignature") kind = strings(params).some((value) => context.listing.has(value)) ? "chain-wide read" : "other";
    else if (["getSlot", "getLatestBlockhash", "getHealth", "getVersion", "getEpochInfo", "getBlockHeight"].includes(method)) kind = "chain-wide read";
    else if (isRegistryRead(method, params)) kind = "registry read";
    else if (method === "getTransaction" && Array.isArray(params) && typeof params[0] === "string" && context.vaultTagged.has(params[0])) kind = "vault-tag raw read";
    return { request, method, kind };
  });
}
