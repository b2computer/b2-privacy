import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decode, encode } from "cborg";
import { B2Error } from "../errors.js";

/** Where the vault's native helper and circuit artifacts live (scripts/build-vault.sh). */
export interface VaultArtifacts {
  readonly proverBin: string;
  readonly zkDir: string;
  /**
   * Another host of the same operations: one CBOR request to one CBOR
   * response (the WebAssembly build). Without it, the native binary runs.
   */
  readonly transport?: (request: Uint8Array) => Promise<Uint8Array>;
}

/** A path beside this module; not a string literal in `new URL`, so a browser bundler does not pull the native binary in. */
const besideThis = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export const DEFAULT_VAULT_ARTIFACTS: VaultArtifacts = Object.freeze({
  proverBin: process.env["VAULT_PROVER_BIN"] ?? besideThis("../../../../programs/vault/target/release/vault-prover"),
  zkDir: process.env["VAULT_ZK_DIR"] ?? besideThis("../../../../programs/vault/target/zk/vault-program"),
});

/** The u64 fields of the exchanged structures; CBOR hands small ones back as numbers. */
const U64_KEYS = new Set(["amount", "assetId", "leafIndex", "slot"]);

export function liftU64(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((entry) => liftU64(entry));
  if (value instanceof Uint8Array) return value;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, liftU64(entry, name)]));
  }
  if (key !== undefined && U64_KEYS.has(key) && typeof value === "number") return BigInt(value);
  return value;
}

function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (value instanceof Uint8Array) return value;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([name, entry]) => [name, withoutUndefined(entry)]),
    );
  }
  return value;
}

/**
 * One request to `vault-prover`: CBOR on stdin, CBOR on stdout, nothing else.
 * A circuit requirement that fails surfaces as `PROGRAM_REQUIREMENT_FAILED`.
 */
export async function callVaultHelper(artifacts: VaultArtifacts, op: string, body: unknown): Promise<unknown> {
  const input = encode({ op, body: withoutUndefined(body) });
  const output = artifacts.transport ? await viaTransport(artifacts.transport, input) : await viaBinary(artifacts, input);
  const response = liftU64(decode(output)) as Record<string, unknown>;
  const error = response["error"] as { name: string; code: string; message: string } | undefined;
  if (error) {
    const requirement = error.code === "PROGRAM_REQUIREMENT_FAILED";
    throw new B2Error(requirement ? "PROGRAM_REQUIREMENT_FAILED" : "VAULT_HELPER_FAILED", "circuit", error.message, {
      details: { name: error.name, code: error.code, op },
    });
  }
  return response;
}

async function viaTransport(transport: (request: Uint8Array) => Promise<Uint8Array>, input: Uint8Array): Promise<Uint8Array> {
  try {
    return await transport(input);
  } catch (cause) {
    throw new B2Error("VAULT_HELPER_FAILED", "circuit", "the vault helper failed", { cause });
  }
}

async function viaBinary(artifacts: VaultArtifacts, input: Uint8Array): Promise<Uint8Array> {
  const output = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(artifacts.proverBin, [artifacts.zkDir], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
    child.on("error", (cause) =>
      reject(new B2Error("VAULT_HELPER_FAILED", "circuit", `cannot run ${artifacts.proverBin}`, { cause })),
    );
    child.on("close", (code) => {
      if (code === 0 || code === 2) resolve(Buffer.concat(chunks));
      else
        reject(
          new B2Error("VAULT_HELPER_FAILED", "circuit", `vault-prover exited with ${code}`, {
            details: { stderr: Buffer.concat(errors).toString("utf8").slice(0, 2000) },
          }),
        );
    });
    child.stdin.end(input);
  });
  return new Uint8Array(output);
}
