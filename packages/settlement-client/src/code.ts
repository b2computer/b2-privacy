// The transfer code: everything a fresh client needs to resume a move with
// empty storage. Its seed derives every share, code and session id.
//
// b2move1: base64url JSON of every parameter (older codes; still accepted).
// b2move2: base58 of a 16-byte short seed (expanded to the move's seed), the
// destination, the level and the start time in seconds, with a 4-byte
// checksum. The amount is read back from the entry market maker's session,
// which the seed names; the market makers are the app's own.

import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressDecoder, getAddressEncoder, getBase58Decoder, getBase58Encoder, type Address } from "@solana/kit";
import { decodeVaultPayee } from "b2-core";
import { derive } from "./chain.ts";
import type { Level } from "./plan.ts";
import { fromHex, hex } from "./protocol.ts";

export interface MoveParams {
  readonly seed: Uint8Array;
  readonly amount: bigint;
  readonly destination: Address;
  /** Entry-only payment to a B2 address (`b2:`): no exit leg. */
  readonly b2Destination?: string;
  readonly level: Level;
  readonly entryMm: string;
  readonly exitMm: string;
  /** When the move started (ms), the origin of its part schedule. */
  readonly startedAt: number;
  /** b2move2 moves: the 16 random bytes the seed expands from (what the short code carries). */
  readonly shortSeed?: Uint8Array;
}

const PREFIX = "b2move1:";
const PREFIX2 = "b2move2:";
const LEVELS: readonly Level[] = ["fast", "standard", "maximum"];
const BODY = 16 + 32 + 1 + 4;
const B2_TAG = 0x80;
const B2_RAW = 70; // version(1) + viewing(33) + claim(32) + b2 checksum(4)
const B2_BODY = 16 + 1 + B2_RAW + 4;
const CHECK = 4;
const SYSTEM_PLACEHOLDER = "11111111111111111111111111111111" as Address;

/** A b2move2 code whose checksum does not match: a character is missing or mistyped. */
export class CodeChecksumError extends Error {
  constructor() {
    super("This code is not valid. Check for missing characters.");
  }
}

const toBase64Url = (text: string) => btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromBase64Url = (text: string) => atob(text.replaceAll("-", "+").replaceAll("_", "/"));

/** The move's 32-byte seed from a short code's 16 bytes. */
export function expandSeed(shortSeed: Uint8Array): Uint8Array {
  if (shortSeed.length !== 16) throw new Error("a short seed is 16 bytes");
  return derive(shortSeed, "move-seed");
}

export function encodeCode(params: MoveParams): string {
  if (params.shortSeed) {
    if (params.b2Destination) {
      decodeVaultPayee(params.b2Destination);
      const raw = new Uint8Array(getBase58Encoder().encode(params.b2Destination.trim().slice(3)));
      if (raw.length !== B2_RAW) throw new Error("unexpected b2 address payload length");
      const body = new Uint8Array(B2_BODY + CHECK);
      body.set(params.shortSeed, 0);
      body[16] = B2_TAG;
      body.set(raw, 17);
      new DataView(body.buffer).setUint32(17 + B2_RAW, Math.floor(params.startedAt / 1000));
      body.set(sha256(body.subarray(0, B2_BODY)).subarray(0, CHECK), B2_BODY);
      return PREFIX2 + getBase58Decoder().decode(body);
    }
    const body = new Uint8Array(BODY + CHECK);
    body.set(params.shortSeed, 0);
    body.set(getAddressEncoder().encode(params.destination), 16);
    body[48] = LEVELS.indexOf(params.level);
    new DataView(body.buffer).setUint32(49, Math.floor(params.startedAt / 1000));
    body.set(sha256(body.subarray(0, BODY)).subarray(0, CHECK), BODY);
    return PREFIX2 + getBase58Decoder().decode(body);
  }
  return PREFIX + toBase64Url(JSON.stringify({ ...params, seed: hex(params.seed), amount: params.amount.toString() }));
}

/** A short code's fields, checksum verified; no network. */
export function parseShortCode(code: string): { shortSeed: Uint8Array; seed: Uint8Array; destination: Address; b2Destination?: string; level: Level; startedAt: number } {
  const text = code.trim();
  if (!text.startsWith(PREFIX2)) throw new Error("not a transfer code");
  let body: Uint8Array;
  try {
    body = new Uint8Array(getBase58Encoder().encode(text.slice(PREFIX2.length)));
  } catch {
    throw new CodeChecksumError();
  }
  if (body.length === B2_BODY + CHECK && body[16] === B2_TAG) {
    const check = sha256(body.subarray(0, B2_BODY)).subarray(0, CHECK);
    if (check.some((byte, index) => byte !== body[B2_BODY + index])) throw new CodeChecksumError();
    const b2Destination = `b2:${getBase58Decoder().decode(body.subarray(17, 17 + B2_RAW))}`;
    try {
      decodeVaultPayee(b2Destination);
    } catch {
      throw new CodeChecksumError();
    }
    const shortSeed = body.slice(0, 16);
    return {
      shortSeed,
      seed: expandSeed(shortSeed),
      destination: SYSTEM_PLACEHOLDER,
      b2Destination,
      level: "fast",
      startedAt: new DataView(body.buffer, body.byteOffset).getUint32(17 + B2_RAW) * 1000,
    };
  }
  if (body.length !== BODY + CHECK) throw new CodeChecksumError();
  const check = sha256(body.subarray(0, BODY)).subarray(0, CHECK);
  if (check.some((byte, index) => byte !== body[BODY + index])) throw new CodeChecksumError();
  const level = LEVELS[body[48]!];
  if (!level) throw new CodeChecksumError();
  const shortSeed = body.slice(0, 16);
  return { shortSeed, seed: expandSeed(shortSeed), destination: getAddressDecoder().decode(body.subarray(16, 48)), level, startedAt: new DataView(body.buffer, body.byteOffset).getUint32(49) * 1000 };
}

export function isShortCode(code: string): boolean {
  return code.trim().startsWith(PREFIX2);
}

/** A b2move1 code's parameters (a b2move2 code needs `resolveCode`, which reads its amount). */
export function decodeCode(code: string): MoveParams {
  if (!code.startsWith(PREFIX)) throw new Error("not a transfer code");
  const json = JSON.parse(fromBase64Url(code.slice(PREFIX.length))) as Record<string, unknown>;
  const seed = fromHex(String(json["seed"]));
  if (seed.length !== 32) throw new Error("a transfer code's seed is 32 bytes");
  return {
    seed,
    amount: BigInt(String(json["amount"])),
    destination: String(json["destination"]) as Address,
    ...(typeof json["b2Destination"] === "string" ? { b2Destination: json["b2Destination"] } : {}),
    level: json["level"] as Level,
    entryMm: String(json["entryMm"]),
    exitMm: String(json["exitMm"]),
    startedAt: Number(json["startedAt"]),
  };
}

/** Either code's parameters: a b2move2 code's amount comes from the entry market maker's record of its session. */
export async function resolveCode(code: string, mms: { readonly entryMm: string; readonly exitMm: string }, fetcher: typeof fetch = globalThis.fetch.bind(globalThis)): Promise<MoveParams> {
  const text = code.trim();
  if (!isShortCode(text)) return decodeCode(text);
  const parsed = parseShortCode(text);
  const session = hex(derive(parsed.seed, "session-entry", 0));
  const response = await fetcher(`${mms.entryMm}/status?session=${session}`);
  if (!response.ok) throw new Error(`market maker: ${response.status}`);
  const status = (await response.json()) as { quote?: { amount?: string } };
  if (!status.quote?.amount) throw new Error("the entry market maker does not know this transfer");
  return {
    seed: parsed.seed,
    shortSeed: parsed.shortSeed,
    amount: BigInt(status.quote.amount),
    destination: parsed.destination,
    ...(parsed.b2Destination ? { b2Destination: parsed.b2Destination } : {}),
    level: parsed.level,
    entryMm: mms.entryMm,
    exitMm: mms.exitMm,
    startedAt: parsed.startedAt,
  };
}
