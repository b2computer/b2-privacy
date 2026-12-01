import "../../desktop/src/renderer/public/fonts/fonts.css";
import "../../desktop/src/renderer/styles.css";
import "./send-privately.css";
import "./wallet.css";
import "./how-it-works.css";
import { setBridge } from "../../desktop/src/renderer/bridge.js";
import { startFailure } from "./boot-message.js";
import { CONFIG } from "./config.js";
import { NotDeterministic, onWallets, seedFrom, walletNames, watchWallets } from "./connect-wallet.js";
import * as guard from "./protection.js";
import { qrSvg } from "./qr.js";

// CSS animations stop while the tab is hidden (see wallet.css).
const markHidden = () => document.documentElement.classList.toggle("doc-hidden", document.visibilityState === "hidden");
document.addEventListener("visibilitychange", markHidden);
markHidden();

if (CONFIG.connectWallet) watchWallets();

/**
 * The page: the desktop app's renderer over `window.b2`, whose every call goes
 * to the engine in a Web Worker. The engine's files load when the user opens
 * Create, Restore or Unlock (`preload`); if one does not match or cannot be
 * downloaded after its retries, the page shows why and offers Retry.
 */
type Answer = { ok: true; value: unknown } | { ok: false; code: string; message: string; signature?: string };
type Ready = { type: "ready"; ok: true } | { type: "ready"; ok: false; file?: string; reason: string; message: string };
type EngineStart = { type: "engine"; ok: true } | { type: "engine"; ok: false; file?: string; reason: string; message: string };
type FromWorker = Ready | EngineStart | { type: "answer"; id: number; answer: Answer } | { type: "event"; event: unknown };

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "b2-engine" });
const pending = new Map<number, (answer: Answer) => void>();
const listeners = new Set<(event: Record<string, unknown>) => void>();
let nextId = 0;

const banner = document.createElement("div");
const text = document.createElement("p");
const retry = document.createElement("button");
retry.className = "btn secondary compact";
retry.dataset["testid"] = "boot-retry";
retry.textContent = "Retry";
banner.append(text, retry);
document.querySelector("main")?.prepend(banner);

/** The banner: "Checking B2's files…" while they load, the reason and Retry when they could not be used. */
function checking(): void {
  banner.hidden = false;
  banner.className = "note banner";
  banner.dataset["testid"] = "boot";
  banner.setAttribute("role", "status");
  text.textContent = "Checking B2's files…";
  retry.hidden = true;
}
function failed(failure: { file?: string; reason: string }): void {
  const shown = startFailure(failure);
  banner.hidden = false;
  banner.className = "note error";
  banner.dataset["testid"] = "fatal";
  banner.setAttribute("role", "alert");
  text.textContent = shown.text;
  retry.hidden = !shown.retry;
}
checking();

let workerFailed = false;
let onReady: (ready: Ready) => void = () => undefined;
worker.addEventListener("message", (message: MessageEvent<FromWorker>) => {
  const data = message.data;
  if (data.type === "ready") onReady(data);
  else if (data.type === "engine") {
    if (data.ok) banner.hidden = true;
    else failed(data);
  } else if (data.type === "answer") {
    pending.get(data.id)?.(data.answer);
    pending.delete(data.id);
  } else if (data.type === "event") for (const listener of listeners) listener(data.event as Record<string, unknown>);
});
worker.addEventListener("error", () => {
  workerFailed = true;
  onReady({ type: "ready", ok: false, reason: "error", message: "the engine did not start" });
});
retry.addEventListener("click", () => {
  if (workerFailed) return window.location.reload();
  checking();
  worker.postMessage({ type: "retry" });
});

const call = (name: string) => (arg?: unknown): Promise<Answer> =>
  new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    worker.postMessage({ id, call: name, arg });
  });

const started = await new Promise<Ready>((resolve) => (onReady = resolve));
if (!started.ok) {
  failed(started);
  await new Promise(() => undefined);
}
banner.hidden = true;

const refused = (code: string, message: string): Answer => ({ ok: false, code, message });
const NOT_VERIFIED = "Face ID / Touch ID did not confirm it.";
/** A wallet was stored or opened in this tab: ask the browser not to evict its storage, and count the tab as open. */
function opened(answer: Answer): Answer {
  if (answer.ok) {
    guard.markOpen();
    void navigator.storage?.persist?.().catch(() => false);
  }
  return answer;
}
/** With "Require Face ID / Touch ID …" on, these calls wait for the authenticator. */
const verified = (name: string, message: string) => async (arg?: unknown): Promise<Answer> => ((await guard.verifyUser()) ? call(name)(arg) : refused("NOT_VERIFIED", message));

const bridge = {
  create: call("create"),
  restore: call("restore"),
  unlock: async (arg?: unknown) => opened(await call("unlock")(arg)),
  lock: call("lock"),
  removeWallet: async () => {
    if (!(await guard.verifyUser())) return refused("NOT_VERIFIED", NOT_VERIFIED);
    const answer = await call("removeWallet")();
    if (answer.ok) guard.forget();
    return answer;
  },
  createDevice: async () => opened(await call("createDevice")()),
  importWallet: async (arg?: unknown) => opened(await call("importWallet")(arg)),
  checkSecret: call("checkSecret"),
  openWallet: async () => (guard.lockedByClose() ? refused("LOCKED_DEVICE", "Unlock with Face ID / Touch ID.") : opened(await call("openWallet")())),
  unlockDevice: async () => ((await guard.verifyUser(true)) ? opened(await call("openWallet")()) : refused("NOT_VERIFIED", NOT_VERIFIED)),
  backupSecrets: async () => ((await guard.verifyIfRegistered()) ? call("backupSecrets")() : refused("NOT_VERIFIED", NOT_VERIFIED)),
  setBackedUp: call("setBackedUp"),
  removePassword: call("removePassword"),
  keepPassword: call("keepPassword"),
  replacePassword: async (arg?: unknown) => opened(await call("replacePassword")(arg)),
  forgetWallet: async () => {
    if (!(await guard.verifyUser())) return refused("NOT_VERIFIED", NOT_VERIFIED);
    const answer = await call("forgetWallet")();
    if (answer.ok) guard.forget();
    return answer;
  },
  ...(CONFIG.connectWallet
    ? {
        walletNames: () => walletNames(),
        onWallets: (listener: () => void) => onWallets(listener),
        continueWith: async (arg: { name: string }) => {
          let seed: Uint8Array;
          try {
            seed = await seedFrom(arg.name);
          } catch (error) {
            if (error instanceof NotDeterministic) return refused("NOT_DETERMINISTIC", "This wallet can't be used to open B2. Create or import a wallet instead.");
            return refused("WALLET_DECLINED", "The wallet did not sign. Nothing was created.");
          }
          const answer = call("importSeed")({ seed });
          seed.fill(0);
          return opened(await answer);
        },
      }
    : {}),
  protection: async (): Promise<Answer> => {
    const current = guard.protection();
    return { ok: true, value: { available: await guard.available(), requireUV: current.requireUV, lockOnClose: current.lockOnClose } };
  },
  setProtection: async (change: { requireUV?: boolean; lockOnClose?: boolean }): Promise<Answer> => {
    try {
      const next = await guard.setProtection(change);
      return { ok: true, value: { available: true, requireUV: next.requireUV, lockOnClose: next.lockOnClose } };
    } catch {
      return refused("NOT_VERIFIED", NOT_VERIFIED);
    }
  },
  address: call("address"),
  publicAccount: call("publicAccount"),
  qr: qrSvg,
  balances: call("balances"),
  shield: verified("shield", `${NOT_VERIFIED} Nothing was made private.`),
  send: verified("send", `${NOT_VERIFIED} Nothing was sent.`),
  unshield: verified("unshield", `${NOT_VERIFIED} Nothing was withdrawn.`),
  history: call("history"),
  syncStatus: call("syncStatus"),
  settings: call("settings"),
  preload: call("preload"),
  fees: call("fees"),
  prepare: call("prepare"),
  replay: call("replay"),
  moveQuote: call("moveQuote"),
  moveRates: call("moveRates"),
  moveStart: call("moveStart"),
  moveResume: call("moveResume"),
  movePay: call("movePay"),
  moveAdvance: call("moveAdvance"),
  moveConfirmRefund: call("moveConfirmRefund"),
  moveState: call("moveState"),
  depositQuote: call("depositQuote"),
  depositStart: call("depositStart"),
  depositList: call("depositList"),
  depositConfirmRefund: call("depositConfirmRefund"),
  depositPay: call("depositPay"),
  async mmRates(): Promise<{ total: string; b2: string; mm: string } | null> {
    if (!CONFIG.entryMm || !CONFIG.exitMm) return null;
    const pct = (bps: number) => {
      const tenths = BigInt(Math.round(bps * 10));
      const frac = (tenths % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
      return frac ? `${tenths / 1000n}.${frac}` : (tenths / 1000n).toString();
    };
    const read = async (base: string) => {
      const res = await fetch(`${base}/config`, { method: "GET" });
      if (!res.ok) throw new Error("unavailable");
      return (await res.json()) as { spreadBps: number; protocolFeeBps: number };
    };
    try {
      const [entry, exit] = await Promise.all([read(CONFIG.entryMm), read(CONFIG.exitMm)]);
      const mm = entry.spreadBps + exit.spreadBps;
      return { b2: pct(exit.protocolFeeBps), mm: pct(mm), total: pct(exit.protocolFeeBps + mm) };
    } catch {
      return null;
    }
  },
  onEvent(listener: (event: Record<string, unknown>) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
setBridge(bridge);
if (CONFIG.exposeBridge) (window as unknown as { b2: unknown }).b2 = bridge;
await import("../../desktop/src/renderer/renderer.ts");
