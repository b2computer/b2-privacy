import type { VaultArtifacts } from "b2-core";
import { decode } from "cborg";
import init, { call, loadCircuit } from "@b2-vault-wasm/vault_prover_wasm.js";
import wasmUrl from "@b2-vault-wasm/vault_prover_wasm_bg.wasm?url";
import { CONFIG } from "./config.js";
import { fetchPinned, type Pin } from "./pins.js";

/**
 * b2-core's vault helper as WebAssembly in this worker: the same library as
 * the native vault-prover, built for this network. The module starts with the
 * app (the sync needs it); the circuits' keys, checked against their pinned
 * sha256, are downloaded after unlock, and each circuit is loaded into the
 * helper on its first proof.
 */
export const VAULT_WASM: Pin = { label: "vault prover (WebAssembly)", url: wasmUrl, sha256: CONFIG.vaultWasmSha256 };

/** Every vault key file, by `<circuit>/<file>`. */
export function vaultPins(): Pin[] {
  return CONFIG.vault.flatMap((entry) => [entry.xbc, entry.pk, entry.vk].map((file) => ({ label: file.label, url: file.path, sha256: file.sha256, bytes: file.bytes })));
}

export const vaultKeyBytes = (): number => CONFIG.vault.reduce((sum, entry) => sum + entry.xbc.bytes + entry.pk.bytes + entry.vk.bytes, 0);

let ready: Promise<void> | undefined;
/** Each key file's checked bytes, by label, downloaded once; a circuit is loaded into the helper on its first proof (loading blocks this worker). */
const files = new Map<string, Promise<Uint8Array>>();
const loaded = new Set<string>();

/** Loads the checked module; refuses to start on a mismatch. */
export function startVaultProver(module?: WebAssembly.Module | Uint8Array): Promise<void> {
  ready ??= (async () => {
    await init({ module_or_path: module ?? (await fetchPinned(VAULT_WASM)) });
  })().catch((error: unknown) => {
    ready = undefined;
    throw error;
  });
  return ready;
}

/** The checked key files of `circuits` (every circuit by default), each downloaded once; `onProgress` hears each file's bytes received so far. A failure can be retried. */
export async function loadVaultKeys(onProgress: (label: string, loaded: number) => void, circuits?: readonly string[]): Promise<void> {
  await ready;
  const pins = CONFIG.vault.filter((entry) => !circuits || circuits.includes(entry.circuit)).flatMap((entry) => [entry.xbc, entry.pk, entry.vk]);
  await Promise.all(
    pins.map((file) => {
      let loading = files.get(file.label);
      if (!loading) {
        loading = fetchPinned({ label: file.label, url: file.path, sha256: file.sha256, bytes: file.bytes }, { onProgress: (bytes) => onProgress(file.label, bytes) });
        loading.catch(() => files.delete(file.label));
        files.set(file.label, loading);
      }
      return loading;
    }),
  );
}

async function loadFor(circuit: string): Promise<void> {
  if (loaded.has(circuit)) return;
  const entry = CONFIG.vault.find((candidate) => candidate.circuit === circuit);
  if (!entry) throw new Error(`no keys for the ${circuit} circuit`);
  const [xbc, pk, vk] = [entry.xbc, entry.pk, entry.vk].map((file) => files.get(file.label));
  if (!xbc || !pk || !vk) throw new Error("the vault proving keys are not loaded");
  loadCircuit(entry.circuit, await xbc, await pk, await vk);
  loaded.add(circuit);
}

/** The transport b2-core calls; `onProve` hears each prove request (the operation's "proving" phase). */
export function vaultArtifacts(onProve: () => void): VaultArtifacts {
  return Object.freeze({
    proverBin: "",
    zkDir: "",
    transport: async (request: Uint8Array) => {
      await ready;
      const envelope = decode(request) as { op?: string; body?: { circuit?: unknown } };
      if (envelope.op === "prove") {
        await loadFor(String(envelope.body?.circuit));
        onProve();
      }
      return call(request);
    },
  });
}
