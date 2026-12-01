import { createHash, randomBytes } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { B2Error } from "b2-core";

/**
 * The network the app is built for. `scripts/build.ts` sets it at build time
 * (`B2_NETWORK`); without it, as in the tests, the app is the localnet build.
 */
export interface NetworkConfig {
  readonly network: "localnet" | "mainnet-beta";
  /** mainnet-beta: what `getGenesisHash` must return. */
  readonly genesisHash?: string;
  /** mainnet-beta: the fee relay (B2_RELAY_URL). */
  readonly relayUrl?: string;
  /** mainnet-beta: where release files live (B2_DOWNLOAD_BASE), one setting. */
  readonly downloadBase?: string;
  /** mainnet-beta: the tree snapshot downloaded on first start, `<downloadBase>/B2-<version>-snapshot.json`, and its pinned sha256. */
  readonly snapshotUrl?: string;
  readonly snapshotSha256?: string;
  /** mainnet-beta: the vault program and its state account; null until the program is deployed. */
  readonly vaultProgramId?: string | null;
  readonly vaultState?: string | null;
  /** The vault program runs vault_universal (mainnet after the S5c upgrade). */
  readonly vaultUniversal?: boolean;
}

declare const __B2_NETWORK__: NetworkConfig | undefined;
declare const __B2_LOCALNET__: boolean | undefined;

export const BUILD_NETWORK: NetworkConfig = typeof __B2_NETWORK__ === "undefined" ? Object.freeze({ network: "localnet" }) : __B2_NETWORK__;
/** False in a mainnet build, where the bundler drops what it guards (the local test sponsor). */
export const LOCALNET_ONLY: boolean = typeof __B2_LOCALNET__ === "undefined" ? true : __B2_LOCALNET__;

export type Operation = "shield" | "send" | "unshield";

/**
 * Fee route of a vault transaction. Localnet: the test sponsor. Mainnet:
 * a shield is paid by the user's own public account; send and unshield go
 * through the relay, unless Unshield's self-rescue pays from the public account.
 */
export function sponsorRoute(network: NetworkConfig["network"], operation: Operation, selfRescue: boolean): "sponsor" | "public" | "relay" {
  if (network === "localnet") return "sponsor";
  if (operation === "shield" || (operation === "unshield" && selfRescue)) return "public";
  return "relay";
}

/** An https URL, or loopback http (for tests and a local node). */
export function rpcUrlAllowed(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname));
  } catch {
    return false;
  }
}

/** A `fetch` that reaches only the given origins; anything else is refused before it leaves. */
export function guardedFetch(origins: () => readonly string[], record?: (url: string, method: string, body: string) => void): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    record?.(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : "");
    if (!origins().includes(new URL(url).origin)) throw new B2Error("NETWORK_EGRESS_BLOCKED", "network", "refusing a request to an origin the app does not use", { details: { host: new URL(url).host } });
    return globalThis.fetch(input, init);
  };
}

/**
 * Downloads the tree snapshot to `dest` and keeps it only if its sha256 is
 * `sha256` (the hash pinned in the build); otherwise `SNAPSHOT_HASH_MISMATCH`
 * and nothing is kept.
 */
export async function downloadSnapshot(input: { url: string; sha256: string; dest: string; fetchImpl?: typeof fetch }): Promise<{ file: string; sha256: string; bytes: number }> {
  const response = await (input.fetchImpl ?? globalThis.fetch)(input.url, { method: "GET" });
  if (!response.ok) throw new B2Error("SNAPSHOT_REJECTED", "network", `the snapshot download answered ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== input.sha256) throw new B2Error("SNAPSHOT_HASH_MISMATCH", "network", "the downloaded snapshot is not the one this app pins", { details: { sha256: actual } });
  const temporary = `${input.dest}.${randomBytes(6).toString("hex")}.part`;
  try {
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, input.dest);
  } finally {
    await rm(temporary, { force: true });
  }
  return { file: input.dest, sha256: actual, bytes: bytes.length };
}
