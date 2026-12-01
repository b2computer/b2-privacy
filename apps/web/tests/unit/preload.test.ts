import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WebConfig } from "../../src/config.js";
import { PRELOAD_SCREENS, PreloadGate, engineFiles, snapshotFiles } from "../../src/preload.js";

const ROOT = new URL("../../../../", import.meta.url).pathname;
const MB = 1_000_000;

/** The mainnet build's large files at their real sizes: the pinned snapshot, the pool SDK's hasher; the vault helper as built (about 6.9 MB). */
async function config(): Promise<{ config: WebConfig; vaultWasm: { label: string; url: string; sha256: string; bytes: number } }> {
  const pinned = JSON.parse(await readFile(join(ROOT, "apps", "web", "mainnet-beta.json"), "utf8")) as Record<string, string>;
  const snapshotBytes = (await stat(join(ROOT, pinned["snapshotFile"]!)).catch(() => ({ size: 28 * MB }))).size;
  const hasherDir = join(ROOT, "node_modules", ".pnpm", "node_modules", "@lightprotocol", "hasher.rs", "dist");
  const hasher = await Promise.all(["light_wasm_hasher_bg.wasm", "hasher_wasm_simd_bg.wasm"].map(async (name) => ({ label: name, path: `/assets/${name}`, sha256: "", bytes: (await stat(join(hasherDir, name))).size })));
  const parts = [];
  for (let at = 0, index = 0; at < snapshotBytes; at += 20 * 1024 * 1024, index++) parts.push({ label: `tree snapshot part ${index + 1}`, path: `/pinned/${index}`, sha256: "", bytes: Math.min(20 * 1024 * 1024, snapshotBytes - at) });
  return {
    config: { hasher, snapshot: { sha256: pinned["snapshotSha256"]!, bytes: snapshotBytes, transactions: 0, parts } } as unknown as WebConfig,
    vaultWasm: { label: "vault prover (WebAssembly)", url: "/assets/vault.wasm", sha256: "", bytes: 6_908_342 },
  };
}

describe("loading before the wallet screens", () => {
  it("nothing over 5 MB is fetched before Create, Restore or Unlock is opened; opening one starts the engine and the snapshot", async () => {
    const { config: built, vaultWasm } = await config();
    const fetched: { url: string; bytes: number }[] = [];
    const gate = new PreloadGate(() => {
      for (const file of [...engineFiles(built, vaultWasm), ...snapshotFiles(built)]) fetched.push({ url: file.url, bytes: file.bytes ?? 0 });
    });
    const total = () => fetched.reduce((sum, file) => sum + file.bytes, 0);

    for (const screen of ["onboarding", "rpc", "settings", "home", "receive"]) gate.shown(screen);
    expect(fetched).toEqual([]);
    expect(total()).toBeLessThan(5 * MB);

    gate.shown("restore");
    expect(fetched.map((file) => file.url)).toEqual(expect.arrayContaining(["/assets/vault.wasm", "/pinned/0"]));
    expect(total()).toBeGreaterThan(20 * MB);

    // Once: Unlock after Restore loads nothing again.
    const after = fetched.length;
    gate.shown("unlock");
    expect(fetched.length).toBe(after);
    expect([...PRELOAD_SCREENS].sort()).toEqual(["create", "restore", "unlock"]);
  });

  it("each of Create, Restore and Unlock starts the preload", () => {
    for (const screen of PRELOAD_SCREENS) {
      let started = 0;
      const gate = new PreloadGate(() => started++);
      gate.shown("onboarding");
      gate.shown(screen);
      gate.shown(screen);
      expect(started, screen).toBe(1);
    }
  });
});
