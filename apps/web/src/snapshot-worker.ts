import "./prelude.js";
import init, { call } from "@b2-vault-wasm/vault_prover_wasm.js";
import { callVaultHelper } from "../../../packages/core/src/vault/helper.js";
import { PinError } from "./pins.js";
import { downloadSnapshot } from "./snapshot.js";

/**
 * The release snapshot, downloaded, checked and decoded by its own instance of
 * the vault helper, so the engine stays free while the user types. Posts
 * `progress` (compressed bytes), `decoding`, then `done` with the decoded
 * snapshot or `failed`.
 */
const post = (message: unknown) => (self as unknown as { postMessage(message: unknown): void }).postMessage(message);

self.addEventListener("message", (message: Event) => {
  const { helper } = (message as MessageEvent<{ helper: WebAssembly.Module }>).data;
  void (async () => {
    try {
      await init({ module_or_path: helper });
      const bytes = await downloadSnapshot((loaded, total) => post({ type: "progress", loaded, total }));
      post({ type: "decoding" });
      const decoded = await callVaultHelper({ proverBin: "", zkDir: "", transport: async (request) => call(request) }, "webSnapshotDecode", { bytes });
      post({ type: "done", decoded });
    } catch (error) {
      post({ type: "failed", ...(error instanceof PinError ? { label: error.label, reason: error.reason } : {}), message: error instanceof Error ? error.message : String(error) });
    }
  })();
});
