// The version 2 web snapshot (packages/core/src/websnapshot2.ts) derived from
// a version 1 web snapshot: decoded by the native vault helper (its trees
// rebuilt and checked against their roots), then the core (listing and full
// checkpoint) and the scan parts, each gzip-compressed. Deterministic: the
// same version 1 file gives the same bytes. Used by `pnpm snapshot:web` and
// by the localnet build.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { DEFAULT_VAULT_ARTIFACTS, decodeWebSnapshot, encodeScanParts, encodeWebSnapshotCore, type VaultArtifacts } from "b2-core";

export interface WebSnapshotV2Files {
  readonly listed: number;
  readonly core: { readonly name: string; readonly sha256: string; readonly bytes: number };
  readonly parts: readonly { readonly name: string; readonly sha256: string; readonly bytes: number; readonly from: number; readonly to: number }[];
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Writes `core.bin.gz`, `scan-<n>.bin.gz` and `manifest.json` into `dir`; returns the manifest. */
export async function writeWebSnapshotV2(v1Gz: Uint8Array, dir: string, artifacts: VaultArtifacts = DEFAULT_VAULT_ARTIFACTS): Promise<WebSnapshotV2Files> {
  const decoded = await decodeWebSnapshot(artifacts, new Uint8Array(gunzipSync(v1Gz)));
  await mkdir(dir, { recursive: true });
  const core = gzipSync(encodeWebSnapshotCore(decoded), { level: 9 });
  await writeFile(join(dir, "core.bin.gz"), core);
  const parts = [];
  for (const [index, part] of encodeScanParts(decoded).entries()) {
    const bytes = gzipSync(part.bytes, { level: 9 });
    const name = `scan-${index + 1}.bin.gz`;
    await writeFile(join(dir, name), bytes);
    parts.push({ name, sha256: sha256(bytes), bytes: bytes.length, from: part.from, to: part.to });
  }
  const manifest: WebSnapshotV2Files = { listed: decoded.listing.length, core: { name: "core.bin.gz", sha256: sha256(core), bytes: core.length }, parts };
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

// node --experimental-transform-types --import ./scripts/resolve-ts.mjs scripts/websnapshot-v2.ts <v1.bin.gz> <dir>
if (import.meta.url === `file://${process.argv[1]}`) {
  const [from, dir] = process.argv.slice(2);
  if (!from || !dir) throw new Error("usage: websnapshot-v2.ts <v1.bin.gz> <dir>");
  const manifest = await writeWebSnapshotV2(new Uint8Array(await readFile(from)), dir);
  process.stdout.write(`version 2 web snapshot: ${manifest.listed} listed, core ${manifest.core.bytes} bytes, ${manifest.parts.length} scan parts\n`);
}

/** A directory `writeWebSnapshotV2` wrote, each file checked against the manifest. */
export async function readWebSnapshotV2(dir: string): Promise<{ manifest: WebSnapshotV2Files; files: Map<string, Uint8Array> }> {
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as WebSnapshotV2Files;
  const files = new Map<string, Uint8Array>();
  for (const file of [manifest.core, ...manifest.parts]) {
    const bytes = new Uint8Array(await readFile(join(dir, file.name)));
    if (sha256(bytes) !== file.sha256) throw new Error(`${file.name} is not the file its manifest names`);
    files.set(file.name, bytes);
  }
  return { manifest, files };
}
