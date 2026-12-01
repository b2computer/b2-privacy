import { contextBridge, ipcRenderer } from "electron";

/**
 * The renderer's only way to the engine: one function per call, each
 * answering `{ ok: true, value }` or `{ ok: false, code, message }`, and one
 * subscription to the engine's progress events.
 */
type Answer = { ok: true; value: unknown } | { ok: false; code: string; message: string; signature?: string };
const call = (name: string) => (arg?: unknown): Promise<Answer> => ipcRenderer.invoke(`b2:${name}`, arg);

const api = {
  create: call("create"),
  restore: call("restore"),
  unlock: call("unlock"),
  lock: call("lock"),
  address: call("address"),
  publicAccount: call("publicAccount"),
  balances: call("balances"),
  shield: call("shield"),
  send: call("send"),
  unshield: call("unshield"),
  history: call("history"),
  syncStatus: call("syncStatus"),
  settings: call("settings"),
  onEvent(listener: (event: unknown) => void): () => void {
    const wrapped = (_: unknown, event: unknown) => listener(event);
    ipcRenderer.on("b2:event", wrapped);
    return () => ipcRenderer.removeListener("b2:event", wrapped);
  },
};

contextBridge.exposeInMainWorld("b2", api);
