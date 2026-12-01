import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getBase58Decoder,
  getBase58Encoder,
  getBase64Encoder,
  type Address,
  type Signature,
} from "@solana/kit";
import { EncryptedScheme, decodeOutputData } from "@heliuslabs/spr/transaction";
import type { B2Connection } from "b2-core";

const base58 = getBase58Decoder();
const base64 = getBase64Encoder();

export interface EvidenceAccount {
  readonly address: string;
  readonly signer: boolean;
  readonly writable: boolean;
  readonly source: "static" | "lookup";
  readonly preLamports: number | null;
  readonly postLamports: number | null;
}

export interface EvidenceInstruction {
  readonly programId: string;
  readonly accounts: readonly string[];
  readonly dataLength: number;
  readonly dataBase58: string;
}

export interface EvidenceOutput {
  readonly ownerTag: string;
  readonly payloadLength: number;
  /** A confidential payload's clear prefix: its recipient's viewing public key. */
  readonly viewingKey: string | null;
  readonly leafIndex: string;
  readonly hash: string;
}

export interface EvidenceShieldedEvent {
  readonly proofless: boolean;
  readonly outputs: readonly EvidenceOutput[];
  readonly nullifiers: readonly string[];
  readonly messageCount: number;
  /** Messages bound to no output: view tag (base58) and data (hex). Public chain data. */
  readonly messages: readonly { readonly viewTag: string; readonly data: string }[];
  readonly txViewingPublicKey: string | null;
}

/** Public chain data for one transaction. Nothing secret is ever stored here. */
export interface Evidence {
  readonly file: string;
  readonly test: string;
  readonly label: string;
  readonly signature: Signature;
  readonly slot: number;
  readonly version: string | number | null;
  readonly err: unknown;
  readonly feePayer: string;
  readonly signers: readonly string[];
  /** Every signature of the transaction, base58. */
  readonly signatures: readonly string[];
  readonly fee: number;
  readonly computeUnitsConsumed: number | null;
  readonly transactionSize: number;
  readonly message: unknown;
  readonly accounts: readonly EvidenceAccount[];
  readonly instructions: readonly EvidenceInstruction[];
  readonly innerInstructions: unknown;
  /** SPL token balance changes; empty for a pure private transfer. */
  readonly tokenBalances: readonly unknown[];
  readonly logs: readonly string[];
  readonly shielded: readonly EvidenceShieldedEvent[];
  readonly rawTransactionBase64: string;
}

/** Converts RPC responses (bigints, typed arrays) into plain JSON values. */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= -BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonSafe(entry)]));
  }
  return value;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

interface RawMessage {
  readonly header: {
    readonly numRequiredSignatures: number;
    readonly numReadonlySignedAccounts: number;
    readonly numReadonlyUnsignedAccounts: number;
  };
  readonly accountKeys: readonly string[];
  readonly instructions: readonly {
    readonly programIdIndex: number;
    readonly accounts: readonly number[];
    readonly data: string;
  }[];
}

export class EvidenceRecorder {
  readonly #conn: B2Connection;
  readonly #dir: string;
  readonly #entries: Evidence[] = [];
  readonly #roles = new Map<string, string>();

  constructor(conn: B2Connection, dir: string) {
    this.#conn = conn;
    this.#dir = dir;
  }

  get entries(): readonly Evidence[] {
    return this.#entries;
  }

  /** Ground-truth labels for the report legend; never used by the observer. */
  annotate(address: Address | string, role: string): void {
    const existing = this.#roles.get(address);
    this.#roles.set(address, existing && existing !== role ? `${existing} / ${role}` : role);
  }

  get roles(): ReadonlyMap<string, string> {
    return this.#roles;
  }

  async reset(): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    for (const name of await readdir(this.#dir)) {
      if (name.endsWith(".json")) await rm(join(this.#dir, name));
    }
  }

  entriesFor(tests: readonly string[]): readonly Evidence[] {
    return this.#entries.filter((entry) => tests.includes(entry.test));
  }

  async capture(signature: Signature, test: string, label: string): Promise<Evidence> {
    const rpc = this.#conn.client.solanaRpc;
    const parsed = await rpc
      .getTransaction(signature, {
        encoding: "json",
        maxSupportedTransactionVersion: 1,
        commitment: "confirmed",
      })
      .send();
    const raw = await rpc
      .getTransaction(signature, {
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
        commitment: "confirmed",
      })
      .send();
    if (parsed === null || raw === null) {
      throw new Error(`transaction ${signature} not found`);
    }
    const json = jsonSafe(parsed) as {
      slot: number;
      version?: string | number;
      transaction: { message: RawMessage; signatures: string[] };
      meta: {
        err: unknown;
        fee: number;
        preBalances: number[];
        postBalances: number[];
        logMessages?: string[] | null;
        innerInstructions?: unknown;
        computeUnitsConsumed?: number;
        loadedAddresses?: { writable: string[]; readonly: string[] };
        preTokenBalances?: unknown[] | null;
        postTokenBalances?: unknown[] | null;
      } | null;
    };
    const rawBase64 = (raw.transaction as readonly [string, string])[0];
    const rawBytes = new Uint8Array(base64.encode(rawBase64));
    const message = json.transaction.message;
    const meta = json.meta;
    const header = message.header;
    const staticKeys = message.accountKeys;
    const loadedWritable = meta?.loadedAddresses?.writable ?? [];
    const loadedReadonly = meta?.loadedAddresses?.readonly ?? [];
    const allKeys = [...staticKeys, ...loadedWritable, ...loadedReadonly];
    const signerCount = header.numRequiredSignatures;
    const accounts: EvidenceAccount[] = allKeys.map((address, index) => {
      const isStatic = index < staticKeys.length;
      const signer = index < signerCount;
      const writable = isStatic
        ? signer
          ? index < signerCount - header.numReadonlySignedAccounts
          : index < staticKeys.length - header.numReadonlyUnsignedAccounts
        : index < staticKeys.length + loadedWritable.length;
      return {
        address,
        signer,
        writable,
        source: isStatic ? "static" : "lookup",
        preLamports: meta?.preBalances[index] ?? null,
        postLamports: meta?.postBalances[index] ?? null,
      };
    });
    const instructions: EvidenceInstruction[] = message.instructions.map((instruction) => ({
      programId: allKeys[instruction.programIdIndex] ?? "?",
      accounts: instruction.accounts.map((index) => allKeys[index] ?? "?"),
      dataLength: base58Length(instruction.data),
      dataBase58: instruction.data,
    }));
    const shielded = await this.#shieldedEvents(signature);
    const index = this.#entries.length + 1;
    const file = `${String(index).padStart(2, "0")}-t${test}-${label}-${signature.slice(0, 8)}.json`;
    const entry: Evidence = {
      file,
      test,
      label,
      signature,
      slot: json.slot,
      version: json.version ?? null,
      err: meta?.err ?? null,
      feePayer: staticKeys[0] ?? "?",
      signers: staticKeys.slice(0, signerCount),
      signatures: json.transaction.signatures,
      fee: meta?.fee ?? 0,
      computeUnitsConsumed: meta?.computeUnitsConsumed ?? null,
      transactionSize: rawBytes.length,
      message,
      accounts,
      instructions,
      innerInstructions: meta?.innerInstructions ?? [],
      tokenBalances: [...(meta?.preTokenBalances ?? []), ...(meta?.postTokenBalances ?? [])],
      logs: meta?.logMessages ?? [],
      shielded,
      rawTransactionBase64: rawBase64,
    };
    this.#entries.push(entry);
    await mkdir(this.#dir, { recursive: true });
    await writeFile(join(this.#dir, file), `${JSON.stringify(entry, null, 2)}\n`);
    return entry;
  }

  async #shieldedEvents(signature: Signature): Promise<EvidenceShieldedEvent[]> {
    const response = await this.#conn.client.getShieldedTransactionsBySignature(signature);
    return response.transactions.map(({ transaction }) => ({
      proofless: transaction.proofless,
      outputs: transaction.outputSlots.map((slot) => ({
        ownerTag: base58.decode(slot.viewTag),
        payloadLength: slot.payload.length,
        viewingKey: viewingKeyPrefix(slot.payload),
        leafIndex: slot.outputContext.leafIndex.toString(),
        hash: hex(slot.outputContext.hash),
      })),
      nullifiers: transaction.nullifiers.map(hex),
      messageCount: transaction.messages.length,
      messages: transaction.messages.map((message) => ({ viewTag: base58.decode(message.viewTag), data: hex(message.data) })),
      txViewingPublicKey:
        transaction.txViewingPublicKey === undefined
          ? null
          : hex(transaction.txViewingPublicKey.toBytes()),
    }));
  }

  /** The legend file: which public address played which role in this run. */
  async writeLegend(): Promise<void> {
    const legend = Object.fromEntries([...this.#roles.entries()].sort(([, a], [, b]) => a.localeCompare(b)));
    await writeFile(
      join(this.#dir, "legend.json"),
      `${JSON.stringify({ note: "Ground truth for reviewers. The observer report does not use this file.", roles: legend }, null, 2)}\n`,
    );
  }
}

const VIEWING_KEY_LENGTH = 33;

function viewingKeyPrefix(payload: Uint8Array): string | null {
  try {
    const frame = decodeOutputData(payload);
    if (frame.encoding !== "encrypted" || frame.scheme !== EncryptedScheme.confidential) return null;
    return frame.body.length < VIEWING_KEY_LENGTH ? null : hex(frame.body.subarray(0, VIEWING_KEY_LENGTH));
  } catch {
    return null;
  }
}

function base58Length(text: string): number {
  return getBase58Encoder().encode(text).length;
}

export function rawBytes(entry: Evidence): Uint8Array {
  return new Uint8Array(base64.encode(entry.rawTransactionBase64));
}

export function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let start = 0; start + needle.length <= haystack.length; start++) {
    for (let offset = 0; offset < needle.length; offset++) {
      if (haystack[start + offset] !== needle[offset]) continue outer;
    }
    return true;
  }
  return false;
}
