import type { PersistedMirrorState, TransactionCache } from "b2-core";
import { get, put, putAll, remove } from "./db.js";

/** Public chain transactions by signature, and the tree mirror's checkpoint: public data, unencrypted. */
export class IndexedDbTransactionCache implements TransactionCache {
  get(signature: string): Promise<string | undefined> {
    return get<string>("transactions", signature);
  }

  put(signature: string, record: string): Promise<void> {
    return put("transactions", signature, record);
  }

  putMany(entries: Iterable<readonly [string, string]>): Promise<void> {
    return putAll("transactions", entries);
  }

  async loadMirrorState(): Promise<PersistedMirrorState | undefined> {
    const state = await get<PersistedMirrorState>("mirror", "state");
    if (!state || state.version !== 1) return undefined;
    return { ...state, listing: [...state.listing], checkpoint: new Uint8Array(state.checkpoint) };
  }

  async saveMirrorState(state: PersistedMirrorState | undefined): Promise<void> {
    if (state === undefined) return remove("mirror", ["state"]);
    await put("mirror", "state", { version: 1, tree: state.tree, poolProgram: state.poolProgram, listing: [...state.listing], checkpoint: new Uint8Array(state.checkpoint) });
  }
}
