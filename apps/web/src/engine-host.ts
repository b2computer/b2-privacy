import { CONFIG } from "./config.js";
import { Engine, type EngineEvent } from "./engine.js";
import { fetchPinned } from "./pins.js";
import { PoolProver } from "./pool-prover.js";
import { engineFiles } from "./preload.js";
import { VAULT_WASM, startVaultProver } from "./vault-prover.js";

/**
 * The engine, loaded when the user first opens Create, Restore or Unlock:
 * the vault helper and the pool SDK's hasher are fetched from the app's
 * origin and checked against their sha256 before it runs.
 */
export async function startEngine(emit: (event: EngineEvent) => void): Promise<Engine> {
  const [vaultWasm] = await Promise.all(engineFiles(CONFIG, VAULT_WASM).map((file) => fetchPinned(file)));
  const helper = await WebAssembly.compile(vaultWasm as BufferSource);
  await startVaultProver(helper);
  const engine = new Engine(emit, new PoolProver(), helper);
  await engine.start();
  return engine;
}
