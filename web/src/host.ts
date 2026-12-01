import type { VaultArtifacts } from "b2-core";
import { decode } from "cborg";
import init, { call, loadCircuit, memoryBytes } from "./wasm/vault_prover_wasm.js";
import wasmUrl from "./wasm/vault_prover_wasm_bg.wasm?url";
import { idbGet, idbPut } from "./storage.js";

export const CIRCUITS = ["deposit", "release", "vault_universal", "shield", "unshield"] as const;
export type CircuitName = (typeof CIRCUITS)[number];
const FILES = ["circuit.xbc", "pk.bin", "vk.bin"] as const;

let ready: Promise<void> | undefined;
const loaded = new Set<string>();

/** Loads the WebAssembly module once (from the page's own origin). */
export function initWasm(): Promise<void> {
  ready ??= init({ module_or_path: wasmUrl }).then(() => undefined);
  return ready;
}

/** A circuit file: from IndexedDB when cached, else from the page's origin, then cached. */
async function circuitFile(circuit: CircuitName, file: (typeof FILES)[number]): Promise<Uint8Array> {
  const key = `circuits/${circuit}/${file}`;
  const cached = await idbGet<Uint8Array>("files", key);
  if (cached) return cached;
  const response = await fetch(`./${key}`);
  if (!response.ok) throw new Error(`${key}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  await idbPut("files", key, bytes);
  return bytes;
}

/** Hands one circuit's artifacts to the module, once per page. */
export async function ensureCircuit(circuit: CircuitName): Promise<void> {
  if (loaded.has(circuit)) return;
  await initWasm();
  const [xbc, pk, vk] = await Promise.all(FILES.map((file) => circuitFile(circuit, file)));
  loadCircuit(circuit, xbc!, pk!, vk!);
  loaded.add(circuit);
}

/** The circuit a prove request names. */
function circuitOf(request: Uint8Array): CircuitName | undefined {
  const { op, body } = decode(request) as { op: string; body: { circuit?: string } };
  return op === "prove" ? CIRCUITS.find((name) => name === body.circuit) : undefined;
}

/** b2-core's vault helper, as the WebAssembly build: loads the circuit a prove request names first. */
export const wasmTransport = async (request: Uint8Array): Promise<Uint8Array> => {
  await initWasm();
  const circuit = circuitOf(request);
  if (circuit) await ensureCircuit(circuit);
  return call(request);
};

export const WASM_ARTIFACTS: VaultArtifacts = Object.freeze({ proverBin: "", zkDir: "", transport: wasmTransport });

export { call as wasmCall, memoryBytes as wasmMemoryBytes };
