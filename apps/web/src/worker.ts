import "./prelude.js";
import { CONFIG } from "./config.js";
import { get } from "./db.js";
import type { Engine, EngineEvent } from "./engine.js";
import { storedWallet } from "./keystore.js";
import { PinError } from "./pins.js";
import { parseSecret } from "./seed.js";

/**
 * The engine's worker. It starts with only what the first screen asks for
 * (whether a wallet exists, the settings). The engine itself, with the files
 * it checks against their sha256 before it runs, loads when the page asks for
 * the preload (Create, Restore or Unlock opened) or for anything else. If
 * those files fail after their retries, the page is told (`engine`), shows
 * why and offers Retry (`{ type: "retry" }`), which loads them again.
 */
type Request = { readonly id: number; readonly call: string; readonly arg?: unknown } | { readonly type: "retry" };
const post = (message: unknown) => (self as unknown as { postMessage(message: unknown): void }).postMessage(message);
const emit = (event: EngineEvent) => post({ type: "event", event });

let engine: Promise<Engine> | undefined;

function loadEngine(): Promise<Engine> {
  engine ??= (async () => {
    const { startEngine } = await import("./engine-host.js");
    const started = await startEngine(emit);
    post({ type: "engine", ok: true });
    return started;
  })().catch((error: unknown) => {
    engine = undefined;
    post({ type: "engine", ok: false, ...(error instanceof PinError ? { file: error.label, reason: error.reason } : { reason: "error" }), message: error instanceof Error ? error.message : String(error) });
    throw error;
  });
  return engine;
}

/** Before the engine loads: what the first screen needs. */
async function firstStatus() {
  const wallet = await storedWallet().catch(() => undefined);
  const stored = CONFIG.sendPrivately ? await get<{ phase?: string }>("meta", "send-privately").catch(() => undefined) : undefined;
  const move = stored && stored.phase !== "done" && stored.phase !== "returned" ? { active: true } : null;
  return { network: CONFIG.network, rpcRequired: false, wallet: wallet !== undefined, kind: wallet?.kind ?? null, backedUp: wallet?.backedUp ?? false, unlocked: false, address: wallet?.address ?? null, rpcUrl: "", rpc: "up", rpcMessage: null, sponsor: null, lastSync: null, busy: null, pending: [], prover: "up", keys: null, sendPrivately: CONFIG.sendPrivately, privateDeposit: Boolean(CONFIG.entryMm), moveLimits: CONFIG.moveLimits, move };
}

/** The import field's live check: which kind of secret it looks like and what is wrong, never the secret. */
function checkSecret(arg: { secret?: unknown } | undefined) {
  const parsed = parseSecret(String(arg?.secret ?? ""));
  return { kind: parsed.kind, valid: "mnemonic" in parsed, message: "mnemonic" in parsed ? null : parsed.message };
}

const handlers: Record<string, (engine: Engine, arg: never) => Promise<unknown>> = {
  create: (e, arg: { password?: unknown }) => e.create(String(arg?.password ?? "")),
  restore: (e, arg: { phrase?: unknown; password?: unknown }) => e.restore(String(arg?.phrase ?? ""), String(arg?.password ?? "")),
  unlock: (e, arg: { password?: unknown }) => e.unlock(String(arg?.password ?? "")),
  createDevice: (e) => e.createDevice(),
  importWallet: (e, arg: { secret?: unknown }) => e.importWallet(String(arg?.secret ?? "")),
  importSeed: (e, arg: { seed?: unknown }) => e.importSeed(arg?.seed instanceof Uint8Array ? arg.seed : new Uint8Array(0)),
  openWallet: (e) => e.openWallet(),
  backupSecrets: (e) => e.backupSecrets(),
  setBackedUp: (e) => e.setBackedUp(),
  removePassword: (e) => e.removePassword(),
  keepPassword: (e) => e.keepPassword(),
  replacePassword: (e, arg: { secret?: unknown }) => e.replacePassword(String(arg?.secret ?? "")),
  forgetWallet: (e) => e.forgetWallet(),
  lock: (e) => e.lock(),
  removeWallet: (e) => e.removeWallet(),
  address: (e) => e.address(),
  publicAccount: (e) => e.publicAccount(),
  balances: (e) => e.balances(),
  shield: (e, arg: { asset?: unknown; amount?: unknown }) => e.shield({ asset: String(arg?.asset), amount: String(arg?.amount) }),
  send: (e, arg: { to?: unknown; asset?: unknown; amount?: unknown }) => e.send({ to: String(arg?.to), asset: String(arg?.asset), amount: String(arg?.amount) }),
  unshield: (e, arg: { to?: unknown; asset?: unknown; amount?: unknown; selfRescue?: unknown }) => e.unshield({ to: String(arg?.to), asset: String(arg?.asset), amount: String(arg?.amount), selfRescue: arg?.selfRescue === true }),
  history: (e) => e.history(),
  syncStatus: async (e, arg: { sync?: unknown } | undefined) => {
    if (arg?.sync) await e.sync();
    return e.status();
  },
  settings: async (e, arg: { rpcUrl?: unknown } | undefined) => {
    if (arg?.rpcUrl !== undefined) throw new (await import("./messages.js")).AppError("FORBIDDEN", "This app uses its own RPC.");
    return e.settings();
  },
  fees: (e) => e.fees(),
  preload: async (e, arg: { everything?: unknown } | undefined) => {
    e.preload(arg?.everything === true);
    return null;
  },
  prepare: async (e) => {
    await e.prepare();
    return null;
  },
  replay: async (e) => {
    e.chooseReplay();
    return null;
  },
  moveQuote: (e, arg: { amount?: unknown; destination?: unknown; level?: unknown }) => e.moveQuote({ amount: String(arg?.amount ?? ""), destination: String(arg?.destination ?? ""), level: arg?.level === "fast" || arg?.level === "maximum" ? arg.level : "standard" }),
  moveRates: (e) => e.moveRates(),
  moveStart: (e, arg: { amount?: unknown; destination?: unknown; level?: unknown }) => e.moveStart({ amount: String(arg?.amount ?? ""), destination: String(arg?.destination ?? ""), level: arg?.level === "fast" || arg?.level === "maximum" ? arg.level : "standard" }),
  moveResume: (e, arg: { code?: unknown } | undefined) => e.moveResume(typeof arg?.code === "string" && arg.code ? { code: arg.code } : undefined),
  movePay: (e) => e.movePay(),
  moveAdvance: async (e, arg: { ms?: unknown }) => e.moveAdvance({ ms: Number(arg?.ms) || 0 }),
  moveConfirmRefund: async (e, arg: { address?: unknown }) => e.moveConfirmRefund({ address: String(arg?.address ?? "") }),
  moveState: (e) => e.moveState(),
  depositQuote: (e, arg: { amount?: string } | undefined) => e.depositQuote({ amount: String(arg?.amount ?? "") }),
  depositStart: (e, arg: { amount?: string } | undefined) => e.depositStart({ amount: String(arg?.amount ?? "") }),
  depositList: async (e) => e.depositList(),
  depositConfirmRefund: async (e, arg: { index?: unknown; address?: unknown }) => e.depositConfirmRefund({ index: Number(arg?.index ?? 0), address: String(arg?.address ?? "") }),
  depositPay: (e) => e.depositPay(),
};

async function answer(request: { readonly call: string; readonly arg?: unknown }): Promise<unknown> {
  if (request.call === "syncStatus" && !(request.arg as { sync?: unknown } | undefined)?.sync && !engine) return { ok: true, value: await firstStatus() };
  if (request.call === "checkSecret") return { ok: true, value: checkSecret(request.arg as { secret?: unknown } | undefined) };
  const handler = handlers[request.call];
  if (!handler) return { ok: false, code: "FORBIDDEN", message: "Not allowed." };
  let started: Engine;
  try {
    started = await loadEngine();
  } catch (error) {
    const file = error instanceof PinError ? error.label : undefined;
    const message = error instanceof PinError && error.reason === "mismatch" ? `${file} is not the file this version of B2 expects. It was not used.` : file ? `${file} could not be downloaded. Check your connection and try again.` : "B2 could not start in this browser.";
    return { ok: false, code: error instanceof PinError && error.reason === "mismatch" ? "PIN_MISMATCH" : "FILES_UNAVAILABLE", message };
  }
  const { toAppError } = await import("./messages.js");
  try {
    return { ok: true, value: (await handler(started, request.arg as never)) ?? null };
  } catch (error) {
    const mapped = toAppError(error);
    return { ok: false, code: mapped.code, message: mapped.message, ...(mapped.signature ? { signature: mapped.signature } : {}) };
  }
}

post({ type: "ready", ok: true });

self.addEventListener("message", (message: Event) => {
  const request = (message as MessageEvent<Request>).data;
  if ("type" in request) {
    if (request.type === "retry") void loadEngine().catch(() => undefined);
    return;
  }
  void answer(request).then((result) => post({ type: "answer", id: request.id, answer: result }));
});
