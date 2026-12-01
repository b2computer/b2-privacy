import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { app, BrowserWindow, ipcMain, protocol, session, type WebContents } from "electron";
import { AppError, Engine, toAppError, type EngineEvent, type TestRecord } from "./engine.js";
import { LOCALNET_ONLY } from "./network.js";

/**
 * The app's main process: the engine (b2-core, the native vault-prover and
 * the pool prover as child processes) and one window whose renderer is
 * sandboxed and talks to the engine only through the preload's bridged API.
 */

const env = process.env;
if (env["B2_USER_DATA"]) app.setPath("userData", env["B2_USER_DATA"]);

const here = new URL(".", import.meta.url).pathname;
/** Packaged: everything under the bundle's resources. Development: the repository's build output. */
const root = app.isPackaged ? process.resourcesPath : join(here, "..", "..", "..", "..");
const paths = app.isPackaged
  ? {
      vaultProver: join(root, "bin", "vault-prover"),
      zkDir: join(root, "zk"),
      poolProver: join(root, "bin", "pool-prover"),
      poolKeys: join(root, "proving-keys"),
    }
  : {
      vaultProver: join(root, "programs", "vault", "target", "release", "vault-prover"),
      zkDir: join(root, "programs", "vault", "target", "zk", "vault-program"),
      poolProver: env["B2_POOL_PROVER"] ?? join(env["HOME"] ?? "", ".config", "zolana", "cache", "cli-v0.10.0", "prover-darwin-arm64-cli-v0.10.0"),
      poolKeys: env["B2_POOL_KEYS"] ?? join(env["HOME"] ?? "", ".config", "zolana", "proving-keys"),
    };

const record: TestRecord | undefined = env["B2_TEST_RECORD"] === "1" ? { net: [], ipc: [] } : undefined;

/**
 * Diagnostics, off unless `B2_DIAGNOSTIC_LOG` names a file: one line per
 * bridge call (sequence, milliseconds since start, call, ok or error code,
 * row count), appended. No wall-clock time and no value of any kind. Several
 * app processes may append to the same file; each counts its own sequence.
 */
const diagnostic = (() => {
  const file = env["B2_DIAGNOSTIC_LOG"];
  if (!file) return undefined;
  const started = performance.now();
  let sequence = 0;
  return (call: string, answer: { ok: boolean; code?: string; value?: unknown }) => {
    const value = answer.value as { balances?: unknown } | undefined;
    const rows = Array.isArray(value) ? value.length : Array.isArray(value?.balances) ? value.balances.length : "-";
    appendFileSync(file, `${++sequence} ${Math.round(performance.now() - started)} ${call} ${answer.ok ? "ok" : answer.code} ${rows}\n`);
  };
})();
const RENDERER = join(here, "..", "renderer");
const ORIGIN = "app://b2";
const CSP = "default-src 'self'";
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css" };

/** The bridged API: one channel per call. Also the recorded surface test 6 compares. */
export const API = ["create", "restore", "unlock", "lock", "address", "publicAccount", "balances", "shield", "send", "unshield", "history", "syncStatus", "settings"] as const;

protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: false } }]);

interface AssetInfo {
  readonly asset: string;
  readonly symbol: string;
  readonly decimals: number;
}
type AssetsEvent = { readonly type: "assets"; readonly assets: readonly AssetInfo[] };

/** Native SOL, plus the entries of the local asset file named by `B2_ASSETS_FILE` (written by the demo setup); never from the network. */
async function loadAssets(file: string | undefined): Promise<AssetInfo[]> {
  const list: AssetInfo[] = [{ asset: "SOL", symbol: "SOL", decimals: 9 }];
  if (!file) return list;
  const parsed = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as { assets?: unknown };
  for (const entry of Array.isArray(parsed.assets) ? (parsed.assets as Partial<AssetInfo>[]) : []) {
    const valid = typeof entry.asset === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(entry.asset) && typeof entry.symbol === "string" && /^[A-Za-z0-9]{1,10}$/.test(entry.symbol) && Number.isInteger(entry.decimals) && entry.decimals! >= 0 && entry.decimals! <= 18;
    if (valid && !list.some((known) => known.asset === entry.asset)) list.push({ asset: entry.asset!, symbol: entry.symbol!, decimals: entry.decimals! });
  }
  return list;
}

let window: BrowserWindow | undefined;
const emit = (event: EngineEvent | AssetsEvent) => {
  record?.ipc.push({ channel: "event", direction: "event", payload: JSON.stringify(event), at: Date.now() });
  window?.webContents.send("b2:event", event);
};
const engine = new Engine(
  {
    userData: app.getPath("userData"),
    ...paths,
    // The local test sponsor exists only in the localnet build; a mainnet build drops this line.
    sponsorFile: LOCALNET_ONLY ? env["B2_SPONSOR_FILE"] : undefined,
    indexerUrl: env["B2_INDEXER_URL"] ?? "http://127.0.0.1:8784",
    defaultRpcUrl: LOCALNET_ONLY ? (env["B2_RPC_URL"] ?? "http://127.0.0.1:8899") : "",
  },
  emit,
  record,
);
const WEB_PREFERENCES = { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, devTools: !app.isPackaged, spellcheck: false } as const;
if (record) (globalThis as { __b2Test?: unknown }).__b2Test = { record, proverPid: () => engine.proverPid, proverState: () => engine.proverState, webPreferences: WEB_PREFERENCES };

type Handler = (arg: never) => Promise<unknown>;
const handlers: Record<(typeof API)[number], Handler> = {
  create: (arg: { password: string }) => engine.create(String(arg?.password ?? "")),
  restore: (arg: { phrase: string; password: string }) => engine.restore(String(arg?.phrase ?? ""), String(arg?.password ?? "")),
  unlock: (arg: { password: string }) => engine.unlock(String(arg?.password ?? "")),
  lock: () => engine.lock(),
  address: () => engine.address(),
  publicAccount: () => engine.publicAccount(),
  balances: () => engine.balances(),
  shield: (arg: { asset: string; amount: string }) => engine.shield({ asset: String(arg?.asset), amount: String(arg?.amount) }),
  send: (arg: { to: string; asset: string; amount: string }) => engine.send({ to: String(arg?.to), asset: String(arg?.asset), amount: String(arg?.amount) }),
  unshield: (arg: { to: string; asset: string; amount: string; selfRescue?: boolean }) => engine.unshield({ to: String(arg?.to), asset: String(arg?.asset), amount: String(arg?.amount), selfRescue: arg?.selfRescue === true }),
  history: () => engine.history(),
  syncStatus: async (arg: { sync?: boolean }) => {
    if (arg?.sync) await engine.sync();
    return engine.status();
  },
  settings: async (arg: { rpcUrl?: string } | undefined) => {
    if (arg?.rpcUrl !== undefined) await engine.setRpc(String(arg.rpcUrl));
    return engine.settings();
  },
};

/** Only our own window's top frame may call the engine. */
function trusted(sender: WebContents, frameUrl: string | undefined): boolean {
  return window !== undefined && sender.id === window.webContents.id && (frameUrl ?? "").startsWith(`${ORIGIN}/`);
}

for (const name of API) {
  ipcMain.handle(`b2:${name}`, async (event, arg: unknown) => {
    record?.ipc.push({ channel: name, direction: "request", payload: JSON.stringify(arg ?? null), at: Date.now() });
    let answer: { ok: true; value: unknown } | { ok: false; code: string; message: string; signature?: string };
    if (!trusted(event.sender, event.senderFrame?.url)) answer = { ok: false, code: "FORBIDDEN", message: "Not allowed." };
    else {
      try {
        answer = { ok: true, value: (await handlers[name](arg as never)) ?? null };
      } catch (error) {
        const mapped = error instanceof AppError ? error : toAppError(error);
        answer = { ok: false, code: mapped.code, message: mapped.message, ...(mapped.signature ? { signature: mapped.signature } : {}) };
      }
    }
    record?.ipc.push({ channel: name, direction: "answer", payload: JSON.stringify(answer), at: Date.now() });
    diagnostic?.(name, answer);
    return answer;
  });
}

app.on("web-contents-created", (_, contents) => {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
});

app.whenReady().then(async () => {
  await engine.start();
  // The renderer's files, served under app://b2/ with the content security policy.
  protocol.handle("app", async (request) => {
    const url = new URL(request.url);
    const file = join(RENDERER, decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname));
    if (url.host !== "b2" || !file.startsWith(RENDERER)) return new Response("not found", { status: 404 });
    const body = await readFile(file).catch(() => undefined);
    if (!body) return new Response("not found", { status: 404 });
    return new Response(body, { status: 200, headers: { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-security-policy": CSP } });
  });
  // Nothing from the network: the renderer may load only its own files.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith(`${ORIGIN}/`) && !details.url.startsWith("devtools://") }));
  session.defaultSession.setPermissionRequestHandler((_, permission, callback) => callback(permission === "clipboard-sanitized-write"));
  window = new BrowserWindow({
    width: 900,
    height: 760,
    title: "B2",
    webPreferences: { ...WEB_PREFERENCES, preload: join(here, "..", "preload", "preload.cjs") },
  });
  window.on("closed", () => {
    window = undefined;
  });
  const assets = await loadAssets(env["B2_ASSETS_FILE"]);
  window.webContents.once("did-finish-load", () => emit({ type: "assets", assets }));
  await window.loadURL(`${ORIGIN}/index.html`);
});

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void engine.quit().finally(() => app.quit());
});
app.on("window-all-closed", () => app.quit());
