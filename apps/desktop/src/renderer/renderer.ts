// The renderer: plain screens over the bridged API (window.b2). It keeps no
// secret: the phrase is in the DOM only between the create answer and its
// confirmation, and a typed phrase only until the restore request is sent.
// Nothing is written to renderer storage, and nothing is copied unless the
// user presses Copy.

import { AmountError, NATIVE, display, parseUnits, short, type AssetInfo } from "./amounts.js";
import { getBridge } from "./bridge.js";
import { assetLabel, groupDigits, labelText } from "./figures.js";
import { attachHowItWorks } from "../../../web/src/how-it-works.js";
import { exactSol, formatSolFee, solNumber } from "../../../web/src/sol-format.js";
import { attachSendPrivately, type SendPrivatelyStatus } from "../../../web/src/send-privately.js";

type Answer<T> = { ok: true; value: T } | { ok: false; code: string; message: string; signature?: string };
type Balance = { asset: string; amount: string };
type Entry = { direction: string; asset: string; amount: string; signature: string; counterparty: string | null; state: string };
interface Bridge {
  create(arg: { password: string }): Promise<Answer<{ phrase: string; address: string }>>;
  restore(arg: { phrase: string; password: string }): Promise<Answer<{ address: string }>>;
  unlock(arg: { password: string }): Promise<Answer<{ address: string }>>;
  lock(): Promise<Answer<null>>;
  address(): Promise<Answer<string>>;
  publicAccount(): Promise<Answer<{ address: string; balances: Balance[] }>>;
  /** The web app's local QR encoder (an SVG string); absent in the desktop app. */
  qr?(text: string): string;
  /** The web app's /config fee rates for /how-it-works, read without starting the engine. */
  mmRates?(): Promise<{ total: string; b2: string; mm: string } | null>;
  /** Private deposits (the web app). */
  depositQuote?(arg: { amount: string }): Promise<Answer<{ min: string; max: string; get?: string; fee?: string; message?: string; localnet?: boolean }>>;
  depositStart?(arg: { amount: string }): Promise<Answer<Deposit>>;
  depositList?(): Promise<Answer<Deposit[]>>;
  depositConfirmRefund?(arg: { index: number; address: string }): Promise<Answer<null>>;
  depositPay?(): Promise<Answer<null>>;
  balances(): Promise<Answer<Balance[]>>;
  shield(arg: { asset: string; amount: string }): Promise<Answer<{ signature: string }>>;
  send(arg: { to: string; asset: string; amount: string }): Promise<Answer<{ signature: string }>>;
  unshield(arg: { to: string; asset: string; amount: string; selfRescue?: boolean }): Promise<Answer<{ signature: string }>>;
  history(): Promise<Answer<Entry[]>>;
  syncStatus(arg?: { sync?: boolean }): Promise<Answer<{ wallet: boolean; unlocked: boolean; address: string | null; rpcUrl: string; rpc: "up" | "down"; rpcMessage: string | null; sponsor: string | null; lastSync: { at: number; transactions: number } | null; pending: string[]; prover: "up" | "unavailable" }>>;
  settings(arg?: { rpcUrl?: string }): Promise<Answer<{ rpcUrl: string; sponsor: string | null; indexerUrl: string }>>;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
  /** The web app only: deletes the wallet from this browser. */
  removeWallet?(): Promise<Answer<null>>;
  /** The web app only: downloads the proving keys again after a failure. */
  prepare?(): Promise<Answer<null>>;
  /** The web app only: after a failed snapshot import, syncs from the chain's first transaction. */
  replay?(): Promise<Answer<null>>;
  /** The web app only: starts loading the engine and the chain snapshot (Create, Restore or Unlock opened). */
  preload?(arg?: { everything: boolean }): Promise<Answer<null>>;
  /** The web app only: the fees of one transaction, read from the chain now (lamports), what the relay charges, and the on-chain pool limits. */
  fees?(): Promise<Answer<{ networkFee: string; poolFee: string; relayFee: string; relay: boolean; maxShieldLamports?: string; maxTotalLamports?: string }>>;
  /** The web app only: wallets kept under a device key, no password (one tap, stay signed in). */
  createDevice?(): Promise<Answer<{ address: string }>>;
  importWallet?(arg: { secret: string }): Promise<Answer<{ address: string }>>;
  checkSecret?(arg: { secret: string }): Promise<Answer<{ kind: "phrase" | "key" | null; valid: boolean; message: string | null }>>;
  openWallet?(): Promise<Answer<{ address: string }>>;
  unlockDevice?(): Promise<Answer<{ address: string }>>;
  backupSecrets?(): Promise<Answer<{ privateKey: string; phrase: string }>>;
  setBackedUp?(): Promise<Answer<null>>;
  removePassword?(): Promise<Answer<{ address: string }>>;
  keepPassword?(): Promise<Answer<null>>;
  replacePassword?(arg: { secret: string }): Promise<Answer<{ address: string }>>;
  forgetWallet?(): Promise<Answer<null>>;
  walletNames?(): string[];
  onWallets?(listener: () => void): void;
  continueWith?(arg: { name: string }): Promise<Answer<{ address: string }>>;
  protection?(): Promise<Answer<{ available: boolean; requireUV: boolean; lockOnClose: boolean }>>;
  setProtection?(arg: { requireUV?: boolean; lockOnClose?: boolean }): Promise<Answer<{ available: boolean; requireUV: boolean; lockOnClose: boolean }>>;
}
const b2 = getBridge<Bridge>();
/** The web app: device wallets (no password); the desktop app keeps its password flow. */
const device = typeof b2.createDevice === "function";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)!;
const all = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) => [...root.querySelectorAll<T>(selector)];
const SCREENS = ["add-funds", "how-it-works", "send-privately", "move-code", "move-deposit", "move-progress", "move-resume", "onboarding", "create", "phrase", "restore", "import", "save-key", "stay-signed-in", "unlock", "home", "send", "receive", "shield", "unshield", "activity", "settings", "rpc"] as const;
type Screen = (typeof SCREENS)[number];
const WALLET_SCREENS: readonly Screen[] = ["home", "send", "receive", "shield", "unshield", "activity", "settings"];
type Operation = "shield" | "send" | "unshield";
const OPERATIONS: readonly Operation[] = ["send", "shield", "unshield"];
const LABELS: Record<Operation, string> = { send: "Send", shield: "Make private", unshield: "Withdraw" };
let current: Screen = "onboarding";

/** Counts screen entries: a read that finishes after its screen was left shows nothing. */
let entered = 0;

/** The asset list from the main process (sent once at load); SOL until it arrives. */
let assets: AssetInfo[] = [NATIVE];
const decimalsOf = (asset: string) => assets.find((entry) => entry.asset === asset)?.decimals ?? 0;
const symbol = (asset: string) => labelText(assetLabel(asset, assets));
/** An amount as shown: whole units grouped by thousands; an asset not on the list in raw units. */
const figure = (asset: string, base: string) => (asset === "SOL" && /^-?\d+$/.test(base) ? solNumber(BigInt(base)) : groupDigits(display(asset, base, assets).amount));
/** The exact SOL amount for a tooltip; empty for other assets. */
const exactTitle = (asset: string, base: string) => (asset === "SOL" && /^-?\d+$/.test(base) ? `${exactSol(BigInt(base))} SOL` : "");
/** "0.25 SOL"; an asset not on the list in raw units with "Token" and its short mint. */
const amountText = (asset: string, base: string) => `${figure(asset, base)} ${symbol(asset)}`;
/** At most this many assets other than SOL beside Home's balance; the rest behind "+N more". */
const HERO_OTHERS = 3;
/** Kept by reference: the hero re-renders around it, so it is not always in the document. */
const homeMore = el("home-more");

/** An asset's name: its symbol, or "Token" and the short mint in mono. */
function labelNode(asset: string): HTMLElement {
  const label = assetLabel(asset, assets);
  const node = document.createElement("span");
  node.className = "sym";
  node.title = asset;
  if ("symbol" in label) node.textContent = label.symbol;
  else {
    const mint = document.createElement("span");
    mint.className = "mint";
    mint.textContent = label.mint;
    node.append("Token ", mint);
  }
  return node;
}

function show(screen: Screen): void {
  if (screen !== "how-it-works" && location.protocol.startsWith("http") && location.pathname.replace(/\/+$/, "") === "/how-it-works") {
    history.pushState(null, "", "/");
  }
  current = screen;
  if (screen === "create" || screen === "restore" || screen === "unlock" || screen === "import") void b2.preload?.({ everything: screen === "restore" || screen === "import" });
  for (const name of SCREENS) el(`screen-${name}`).hidden = name !== screen;
  el("nav").hidden = !WALLET_SCREENS.includes(screen) && screen !== "add-funds";
  for (const name of WALLET_SCREENS) {
    const link = el(`nav-${name}`);
    if (name === screen) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  clearError();
  const section = el(`screen-${screen}`);
  const slot = section.querySelector(".error-slot") ?? document.querySelector("[data-error-home]")!;
  slot.append(el("error"));
  if ((OPERATIONS as readonly string[]).includes(screen)) resetForm(screen as Operation);
  window.scrollTo(0, 0);
  section.dataset["loaded"] = "false";
  const visit = ++entered;
  void enter(screen, visit).finally(() => {
    if (visit === entered) section.dataset["loaded"] = "true";
  });
}

function error(message: string): void {
  const node = el("error");
  node.textContent = message;
  node.hidden = false;
}

function clearError(): void {
  el("error").hidden = true;
  el("error").textContent = "";
}

function status(text: string): void {
  const node = el("operation-status");
  node.textContent = text;
  node.hidden = text === "";
}

async function value<T>(answer: Promise<Answer<T>>, visit?: number): Promise<T | undefined> {
  const result = await answer;
  if (result.ok) return result.value;
  if (visit !== undefined && visit !== entered) return undefined;
  error(result.message);
  el("error").dataset["code"] = result.code;
  return undefined;
}

/** Balances shown in whole units, each with a hidden `prefix-<asset>` cell holding the raw base units. */
function table(id: string, rows: Balance[], prefix: string, style: "big" | "rows" = "rows"): void {
  const node = el(id);
  // The web app shows the balances it last knew at once (Updating… beside them); the desktop app waits for its first sync.
  const waiting = !device && prefix === "private-balance" && !synced();
  if (id === "private-balances" || id === "public-balances") homeTotal(id, rows, waiting);
  node.classList.toggle("waiting", waiting);
  const list = rows.length === 0 ? [{ asset: "SOL", amount: "0" }] : rows;
  const raws = list.map((row) => {
    const raw = document.createElement("span");
    raw.className = "sr-only";
    raw.textContent = row.amount;
    raw.dataset["testid"] = `${prefix}-${row.asset}`;
    return raw;
  });
  if (style === "big") return hero(node, list, raws, waiting);
  node.replaceChildren(
    ...list.map((row, position) => {
      const item = document.createElement("div");
      item.className = row.asset === "SOL" ? "row native" : "row";
      const amount = document.createElement("span");
      amount.className = "amount";
      amount.textContent = figure(row.asset, row.amount);
      amount.title = exactTitle(row.asset, row.amount);
      if (waiting) {
        amount.textContent = "Syncing…";
        amount.classList.add("syncing");
        item.append(...(position === 0 ? [amount] : []), raws[position]!);
      } else item.append(labelNode(row.asset), amount, raws[position]!);
      return item;
    }),
  );
}

/** Home's balance: SOL large, then up to HERO_OTHERS other assets in one row, and "+N more" for the rest. */
function hero(node: HTMLElement, list: Balance[], raws: HTMLElement[], waiting: boolean): void {
  const main = document.createElement("div");
  main.className = "big";
  const amount = document.createElement("span");
  amount.className = "num";
  homeMore.hidden = true;
  if (waiting) {
    amount.textContent = "Syncing…";
    amount.classList.add("syncing");
    main.append(amount);
    node.replaceChildren(main, ...raws);
    return;
  }
  amount.textContent = figure("SOL", list.find((row) => row.asset === "SOL")?.amount ?? "0");
  amount.title = exactTitle("SOL", list.find((row) => row.asset === "SOL")?.amount ?? "0");
  main.append(amount, labelNode("SOL"));
  const others = list.filter((row) => row.asset !== "SOL");
  if (others.length === 0) {
    node.replaceChildren(main, ...raws);
    return;
  }
  const strip = document.createElement("div");
  strip.className = "others";
  for (const row of others.slice(0, HERO_OTHERS)) {
    const item = document.createElement("div");
    item.className = "other";
    const figureNode = document.createElement("span");
    figureNode.className = "num";
    figureNode.textContent = figure(row.asset, row.amount);
    item.append(figureNode, labelNode(row.asset));
    strip.append(item);
  }
  if (others.length > HERO_OTHERS) {
    homeMore.textContent = `+${others.length - HERO_OTHERS} more`;
    homeMore.hidden = false;
    strip.append(homeMore);
  }
  node.replaceChildren(main, strip, ...raws);
}

function options(id: string, held: string[]): void {
  const select = el<HTMLSelectElement>(id);
  const previous = select.value;
  select.replaceChildren(
    ...[...new Set(["SOL", ...held])].map((asset) => {
      const option = document.createElement("option");
      option.value = asset;
      option.textContent = symbol(asset);
      return option;
    }),
  );
  if ([...select.options].some((option) => option.value === previous)) select.value = previous;
}

let address = "";
let publicAddress = "";

/** Home's Public row offers Make private above this much SOL: a shield's fees, with room. */
const PUBLIC_FEE_RESERVE = 5_000_000n;
const homeSol: { private?: bigint | undefined; public?: bigint } = {};
/** Home's total (private and public SOL) and the Public row's Make private button. */
function homeTotal(id: string, rows: Balance[], waiting: boolean): void {
  const sol = BigInt(rows.find((row) => row.asset === "SOL")?.amount ?? "0");
  if (id === "private-balances") homeSol.private = waiting ? undefined : sol;
  else {
    homeSol.public = sol;
    el("home-shield-public").hidden = sol <= PUBLIC_FEE_RESERVE;
    el("home-public-reserve").hidden = !(sol > 0n && sol <= PUBLIC_FEE_RESERVE);
  }
  const total = el("home-total").querySelector<HTMLElement>(".num")!;
  const known = homeSol.private !== undefined && homeSol.public !== undefined;
  total.textContent = known ? figure("SOL", (homeSol.private! + homeSol.public!).toString()) : "–";
}
/** What each form's balance line reads from: private balances for Send and Unshield, public for Shield. */
const held: Record<Operation, Balance[]> = { send: [], shield: [], unshield: [] };
/** The last history read, shown on Home without reading again. */
let lastHistory: Entry[] = [];
/** Until the first sync after unlock, create or restore completes, private balances read "Syncing…" (never a false zero). */
let firstSync: "none" | "pending" | "done" | "failed" = "none";
const synced = () => firstSync === "done";
/** The first sync completed and its balances are being read: the hero still reads "Syncing…". */
let settling = false;
/** History entries already seen; set from the first full history after the first sync, so older entries raise no notice. */
let known: Set<string> | undefined;
const entryKey = (entry: Entry) => `${entry.signature}|${entry.direction}|${entry.asset}|${entry.amount}`;
/** A sync runs (engine events) or an operation runs (this renderer): auto-refresh skips its tick. */
let syncing = false;
let busy = 0;

function showAddress(): void {
  el("private-address").textContent = address;
  for (const node of all('[data-short="private"]')) node.textContent = short(address);
}

async function publicBalances(tableId: string, prefix: string, visit: number): Promise<Balance[]> {
  const account = await value(b2.publicAccount(), visit);
  if (!account || visit !== entered) return [];
  publicAddress = account.address;
  el("public-address").textContent = account.address;
  for (const node of all('[data-short="public"]')) node.textContent = short(account.address);
  el("shield-public-address").textContent = short(account.address);
  el("shield-public-address").title = account.address;
  table(tableId, account.balances, prefix);
  return account.balances;
}

/** Each screen reads what it shows when it is entered; public balances only on Home, Shield and Unshield. */
async function enter(screen: Screen, visit: number): Promise<void> {
  const left = () => visit !== entered;
  if (screen === "home") {
    address = (await value(b2.address(), visit)) ?? address;
    if (left()) return;
    showAddress();
    if (device) {
      const banner = () => (el("backup-banner").hidden = walletState.kind !== "device" || walletState.backedUp);
      banner();
      void readWallet().then(() => {
        if (!left()) banner();
      });
    }
    renderHistory(document.querySelector("[data-home-activity]")!, lastHistory, false);
    document.querySelector<HTMLElement>("[data-home-activity-empty]")!.hidden = lastHistory.length > 0;
    const balances = await value(b2.balances(), visit);
    if (left()) return;
    if (balances) table("private-balances", balances, "private-balance", "big");
    await publicBalances("public-balances", "public-balance", visit);
  } else if (screen === "add-funds") {
    enterAddFunds(visit);
  } else if (screen === "receive") {
    el("receive-address").textContent = address || ((await value(b2.address(), visit)) ?? "");
    const solana = publicAddress || ((await value(b2.publicAccount(), visit))?.address ?? "");
    if (left() || !solana) return;
    publicAddress = solana;
    el("receive-solana-address").textContent = solana;
    const qr = el("receive-qr");
    qr.hidden = !b2.qr;
    if (b2.qr) qr.innerHTML = b2.qr(solana);
  } else if (screen === "send") {
    checkSendTo();
    const balances = (await value(b2.balances(), visit)) ?? [];
    if (left()) return;
    held.send = balances;
    options("send-asset", balances.map((entry) => entry.asset));
    formLine("send");
    void loadFees("send");
  } else if (screen === "shield") {
    showAddress();
    const balances = await publicBalances("shield-public-balances", "shield-public-balance", visit);
    if (left()) return;
    held.shield = balances;
    options("shield-asset", balances.map((entry) => entry.asset));
    formLine("shield");
    void loadFees("shield");
  } else if (screen === "unshield") {
    showAddress();
    await publicBalances("unshield-public-balances", "unshield-public-balance", visit);
    const balances = (await value(b2.balances(), visit)) ?? [];
    if (left()) return;
    held.unshield = balances;
    options("unshield-asset", balances.map((entry) => entry.asset));
    formLine("unshield");
    void loadFees("unshield");
  } else if (screen === "activity") {
    await activity(visit);
  } else if (screen === "settings") {
    document.querySelector("[data-settings-saved]")!.textContent = "";
    const settings = await value(b2.settings(), visit);
    if (settings && !left()) {
      el<HTMLInputElement>("settings-rpc").value = settings.rpcUrl;
      // The web app has no RPC of the user's own: its CSP allows only the build's RPC.
      if ((settings as { customRpc?: boolean }).customRpc === false) for (const node of all("[data-rpc-setting]")) node.hidden = true;
      el("settings-sponsor").textContent = settings.sponsor ?? (el("settings-sponsor").dataset["relay"] ? "the fee relay (send and withdraw)" : "none configured");
      el("settings-indexer").textContent = settings.indexerUrl;
    }
    if (device) await deviceSettings(visit);
  } else if (screen === "unlock") {
    const state = await value(b2.syncStatus(), visit);
    el("unlock-address").textContent = state?.address ?? "";
    el<HTMLInputElement>("unlock-password").value = "";
    const byDevice = (state as { kind?: string } | undefined)?.kind === "device";
    for (const node of all("[data-unlock-password]")) node.hidden = byDevice;
    el("unlock-device").hidden = !byDevice;
    for (const node of all("[data-unlock-help]")) node.hidden = !device || byDevice;
  }
}

/** What the web app knows of the wallet on this device: its kind and whether it was backed up. */
const walletState: { kind: "device" | "password" | null; backedUp: boolean; derived: boolean } = { kind: null, backedUp: false, derived: false };
async function readWallet(): Promise<{ wallet: boolean; unlocked: boolean }> {
  const state = (await b2.syncStatus()) as Answer<{ wallet: boolean; unlocked: boolean; kind?: "device" | "password" | null; backedUp?: boolean; derived?: boolean }>;
  if (!state.ok) return { wallet: false, unlocked: false };
  walletState.kind = state.value.kind ?? null;
  walletState.backedUp = state.value.backedUp === true;
  walletState.derived = state.value.derived === true;
  // A device wallet stays signed in: no Lock; Settings has Sign out instead.
  const lockable = walletState.kind !== "device";
  el("header-lock").hidden = !lockable;
  el("settings-lock").hidden = !lockable;
  return { wallet: state.value.wallet, unlocked: state.value.unlocked };
}

async function deviceSettings(visit: number): Promise<void> {
  await readWallet();
  if (visit !== entered) return;
  document.querySelector<HTMLElement>("[data-settings-wallet]")!.hidden = false;
  el("settings-derived-notice").hidden = !walletState.derived;
  el("settings-backup").hidden = walletState.kind !== "device";
  const protection = b2.protection ? await value(b2.protection(), visit) : undefined;
  if (visit !== entered) return;
  el("settings-protection").hidden = !(protection?.available && walletState.kind === "device");
  el<HTMLInputElement>("settings-require-uv").checked = protection?.requireUV === true;
  el<HTMLInputElement>("settings-lock-close").checked = protection?.lockOnClose === true;
}

/**
 * "Open wallet": a device wallet opens straight to Home (or asks for Face ID /
 * Touch ID when it locks with the tab), a password wallet from before asks
 * for its password, and without a wallet the entry screen's three actions.
 */
async function openWallet(): Promise<void> {
  const state = await readWallet();
  if (!state.wallet) return show("onboarding");
  if (state.unlocked) return show("home");
  if (walletState.kind !== "device" || !b2.openWallet) return show("unlock");
  const answer = await b2.openWallet();
  if (answer.ok) {
    address = answer.value.address;
    return show("home");
  }
  if (answer.code === "LOCKED_DEVICE") return show("unlock");
  error(answer.message);
}

const TITLES: Record<string, string> = { sent: "Sent", received: "Received", shield: "Made private", unshield: "Withdrawn", deposit: "Added privately" };

/** One row per history entry. With `cells`, each row also carries its raw values (the Activity screen's rows). */
function renderHistory(list: HTMLElement, entries: Entry[], cells: boolean): void {
  list.replaceChildren(
    ...entries.map((entry) => {
      const row = document.createElement("div");
      row.className = "entry";
      if (cells) {
        row.dataset["testid"] = "activity-row";
        row.dataset["signature"] = entry.signature;
        row.dataset["state"] = entry.state;
        const raw = document.createElement("div");
        raw.className = "sr-only";
        for (const [key, text] of [["direction", entry.direction], ["asset", entry.asset], ["amount", entry.amount], ["state", entry.state], ["counterparty", entry.counterparty ?? ""], ["signature", entry.signature]] as const) {
          const cell = document.createElement("span");
          cell.dataset["testid"] = `activity-${key}`;
          cell.textContent = text;
          raw.append(cell);
        }
        row.append(raw);
      }
      row.append(badge(entry.direction));
      const what = document.createElement("div");
      what.className = "what";
      const title = document.createElement("span");
      title.className = "what-title";
      title.textContent = TITLES[entry.direction] ?? entry.direction;
      const line = document.createElement("span");
      line.className = "what-line";
      line.textContent =
        entry.state === "pending" ? "Pending: not confirmed yet" :
        entry.direction === "sent" ? (entry.counterparty ? `To ${short(entry.counterparty)}` : "To a B2 address") :
        entry.direction === "received" ? "The sender is hidden from you too" :
        entry.direction === "deposit" ? "Through a private deposit" :
        entry.direction === "shield" ? "From your public account" :
        `To ${short(entry.counterparty ?? "")}`;
      what.append(title, line);
      row.append(what);
      if (entry.direction === "shield" || entry.direction === "unshield") row.append(chip("visible", "Visible"));
      const amount = document.createElement("span");
      amount.className = "entry-amount";
      const sign = entry.direction === "received" || entry.direction === "shield" || entry.direction === "deposit" ? "+" : "−";
      if (entry.amount) amount.append(`${sign}${figure(entry.asset, entry.amount)} `, labelNode(entry.asset));
      row.append(amount);
      return row;
    }),
  );
}

const ICONS: Record<string, string> = { sent: "#i-arrow-up-right", received: "#i-arrow-down-left", shield: "#i-shield", unshield: "#i-exit", deposit: "#i-arrow-down-left" };

/** An activity row's icon: orange for what arrived, neutral for the rest. */
function badge(direction: string): HTMLElement {
  const node = document.createElement("span");
  node.className = direction === "received" ? "badge primary" : "badge";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "i");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", ICONS[direction] ?? "#i-arrow-right");
  svg.append(use);
  node.append(svg);
  return node;
}

function chip(kind: "visible" | "hidden", label: string): HTMLElement {
  const node = document.createElement("span");
  node.className = `chip chip-${kind}`;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "i");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", kind === "visible" ? "#i-eye" : "#i-eye-off");
  svg.append(use);
  node.append(svg, label);
  return node;
}

/**
 * Activity's rows. An error answer never empties the list: the rows shown stay,
 * and while the screen is open the read is tried again, up to 10 times a
 * second apart (a read during the first sync can fail on a transaction file the
 * sync is still writing). A locked wallet is not retried.
 */
async function activity(visit = entered): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const answer = await b2.history();
    if (visit !== entered) return;
    if (answer.ok) {
      absorb(answer.value);
      break;
    }
    if (answer.code === "LOCKED" || attempt >= 10) {
      error(answer.message);
      el("error").dataset["code"] = answer.code;
      break;
    }
    await new Promise((done) => window.setTimeout(done, 1000));
    if (visit !== entered) return;
  }
  renderHistory(el("activity"), lastHistory, true);
  showEmpty();
}

/** Activity's empty-state line: "Syncing…" until the first sync completes. */
function showEmpty(): void {
  const empty = document.querySelector<HTMLElement>("[data-activity-empty]")!;
  empty.textContent = synced() ? "Nothing yet." : "Syncing…";
  empty.hidden = synced() && lastHistory.length > 0;
}

/** Takes a fresh history: a notice for each Received entry not seen before (none for what was known at the first sync). */
function absorb(entries: Entry[]): void {
  lastHistory = entries;
  if (!synced()) return;
  if (known === undefined) {
    known = new Set(entries.map(entryKey));
    return;
  }
  for (const entry of entries) {
    const key = entryKey(entry);
    if (known.has(key)) continue;
    known.add(key);
    if (entry.direction === "received" && entry.amount) notice(`Received ${amountText(entry.asset, entry.amount)}`);
  }
}

/** A notice at the top centre for 6 seconds; several stack. */
function notice(text: string): void {
  const item = document.createElement("div");
  item.className = "notice";
  item.dataset["testid"] = "notice";
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "i");
  svg.setAttribute("viewBox", "0 0 24 24");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M5 12.5l4.5 4.5L19 7.5");
  svg.append(path);
  const label = document.createElement("span");
  label.textContent = text;
  item.append(svg, label);
  document.querySelector("[data-notices]")!.append(item);
  window.setTimeout(() => item.remove(), 6000);
}

/**
 * The private sync and history reload of Activity's Refresh, then the private
 * balances wherever they are shown. Never reads the public account.
 */
async function refreshPrivate(): Promise<void> {
  await value(b2.syncStatus({ sync: true }));
  const entries = await value(b2.history());
  if (entries) absorb(entries);
  const balances = await value(b2.balances());
  if (!balances) return;
  held.send = balances;
  held.unshield = balances;
  if (current === "home") {
    table("private-balances", balances, "private-balance", "big");
    renderHistory(document.querySelector("[data-home-activity]")!, lastHistory, false);
    document.querySelector<HTMLElement>("[data-home-activity-empty]")!.hidden = lastHistory.length > 0;
    if (device) await publicBalances("public-balances", "public-balance", entered);
  } else if (current === "activity") {
    renderHistory(el("activity"), lastHistory, true);
    showEmpty();
  } else if (current === "send" || current === "unshield") {
    formLine(current);
  }
}

const TICK_MS = 15_000;
let timer: number | undefined;
let missed = false;
/** Auto-refresh: every 15 seconds while unlocked and visible, from 15 seconds after the first sync. */
function scheduleTick(): void {
  window.clearTimeout(timer);
  timer = synced() && WALLET_SCREENS.includes(current) ? window.setTimeout(() => void tick(), TICK_MS) : undefined;
}
async function tick(): Promise<void> {
  timer = undefined;
  if (!synced() || !WALLET_SCREENS.includes(current)) return;
  if (document.visibilityState !== "visible") {
    missed = true;
    return;
  }
  if (!syncing && busy === 0) {
    busy++;
    try {
      await refreshPrivate();
    } finally {
      busy--;
    }
  }
  scheduleTick();
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && missed) {
    missed = false;
    void tick();
  }
});
function stopTicks(): void {
  window.clearTimeout(timer);
  timer = undefined;
  missed = false;
}

/** After unlock, create or restore: balances wait for the first sync. */
function startFirstSync(): void {
  firstSync = "pending";
  known = undefined;
  lastHistory = [];
  syncFailed(undefined);
  stopTicks();
  paintSync();
}

/** "40 s", "12 min", "6 h": an estimate of time left. */
function duration(seconds: number): string {
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
}

/**
 * The first sync's failure: the engine's message in a note box with "Try
 * again"; when the engine offers a full replay (`replaySeconds`, the web app
 * after a failed snapshot import), also "Sync from the chain instead".
 */
function syncFailed(message: string | undefined, replaySeconds?: number): void {
  const box = document.querySelector<HTMLElement>("[data-sync-failed]")!;
  box.hidden = message === undefined;
  box.querySelector("[data-sync-failed-text]")!.textContent = message ?? "";
  const replay = el("sync-replay");
  replay.hidden = message === undefined || replaySeconds === undefined || b2.replay === undefined;
  replay.textContent = `Sync from the chain instead (about ${duration(replaySeconds ?? 0)})`;
}

/** The web app's proving keys while they download after unlock; undefined in the desktop app, which has them already. */
let keys: { phase: string; percent: number; message?: string; ready?: string[] } | undefined;

/** The keys' state on each operation form: its button reads "Preparing… NN%" (formLine), a failure shows with "Try again". */
function paintKeys(): void {
  for (const name of OPERATIONS) {
    const note = document.querySelector<HTMLElement>(`[data-keys="${name}"]`)!;
    note.hidden = keys?.phase !== "failed";
    note.querySelector("[data-keys-text]")!.textContent = keys?.message ?? "";
    el(`${name}-keys-retry`).hidden = keys?.phase !== "failed";
    formLine(name);
  }
}

/** The first sync completed: real balances replace "Syncing…", the history baseline is set, auto-refresh starts. */
async function firstSyncDone(): Promise<void> {
  firstSync = "done";
  settling = true;
  syncFailed(undefined);
  try {
    const entries = await value(b2.history());
    if (entries) absorb(entries);
    if (current === "home" || current === "activity" || current === "send" || current === "unshield") {
      const balances = await value(b2.balances());
      if (balances) {
        held.send = balances;
        held.unshield = balances;
        if (current === "home") table("private-balances", balances, "private-balance", "big");
        else if (current !== "activity") formLine(current);
      }
      if (current === "activity") {
        renderHistory(el("activity"), lastHistory, true);
        showEmpty();
      }
      if (current === "home") {
        renderHistory(document.querySelector("[data-home-activity]")!, lastHistory, false);
        document.querySelector<HTMLElement>("[data-home-activity-empty]")!.hidden = lastHistory.length > 0;
      }
    }
  } finally {
    settling = false;
    paintSync();
    paintKeys();
  }
  scheduleTick();
}

const input = (id: string) => el<HTMLInputElement>(id);
const field = (name: Operation, key: "asset" | "amount" | "to") => el<HTMLInputElement>(`${name}-${key}`);

/** The fees read when an operation's form opened (the web app); undefined in the desktop app, whose fee lines are fixed. */
let fees: { networkFee: string; poolFee: string; relayFee: string; relay: boolean; maxShieldLamports?: string; maxTotalLamports?: string } | undefined;

async function loadFees(name: Operation): Promise<void> {
  if (!b2.fees) return;
  const read = await value(b2.fees());
  if (!read) return;
  fees = read;
  if (name === "shield" && read.maxShieldLamports) {
    el("shield-cap-hint").textContent = `Up to ${solNumber(BigInt(read.maxShieldLamports))} SOL per deposit.`;
  }
  formLine(name);
}

/** One value of the review: an amount in lamports (or base units), kept as `data-lamports` too. */
function reviewValue(node: Element, asset: string, amount: bigint | undefined, text?: string): void {
  node.textContent = text ?? amountText(asset, (amount ?? 0n).toString());
  (node as HTMLElement).dataset["lamports"] = amount === undefined ? "" : amount.toString();
}

/**
 * The review under the form: the amount, the pool's fee, the network fee and
 * the total. A shield pays both fees from the public account; a send or an
 * unshield leaves them to the relay ("Paid by the relay", or its fee if it
 * charges one), unless Unshield's self-rescue pays them from the public account.
 */
function paintReview(name: Operation, asset: string): void {
  const box = document.querySelector<HTMLElement>(`[data-review="${name}"]`);
  if (!box || !fees) return;
  document.querySelector<HTMLElement>(`[data-fee-static="${name}"]`)!.hidden = true;
  box.hidden = false;
  const amount = BigInt(baseUnits(name) ?? "0");
  const ownFees = name === "shield" || (name === "unshield" && el<HTMLInputElement>("unshield-self-rescue").checked);
  const pool = BigInt(fees.poolFee);
  const network = BigInt(fees.networkFee);
  const relayFee = BigInt(fees.relayFee);
  const byRelay = relayFee > 0n ? undefined : "Paid by the relay";
  reviewValue(box.querySelector("[data-review-amount]")!, asset, amount);
  reviewValue(box.querySelector("[data-review-pool]")!, "SOL", ownFees ? pool : relayFee, ownFees ? formatSolFee(pool) : (byRelay ?? `${formatSolFee(relayFee)} relay fee`));
  reviewValue(box.querySelector("[data-review-network]")!, "SOL", ownFees ? network : 0n, ownFees ? formatSolFee(network) : byRelay ?? "Paid by the relay");
  const feeTotal = ownFees ? pool + network : relayFee;
  box.querySelector("[data-review-total-label]")!.textContent = name === "shield" ? "Total from your public account" : ownFees ? "Total (fees from your public account)" : "Total from your private balance";
  const total = box.querySelector("[data-review-total]")!;
  if (asset === "SOL" && (name === "shield" || !ownFees)) reviewValue(total, "SOL", amount + feeTotal);
  else reviewValue(total, asset, undefined, `${amountText(asset, amount.toString())} + ${formatSolFee(feeTotal)}`);
}

/** The balance line under Token and Amount, and the button's label. */
function formLine(name: Operation): void {
  const asset = field(name, "asset").value || "SOL";
  paintReview(name, asset);
  const amount = held[name].find((entry) => entry.asset === asset)?.amount ?? "0";
  const where = name === "shield" ? "in the public account" : "in your private balance";
  document.querySelector(`[data-line="${name}"]`)!.textContent = name !== "shield" && !synced() ? (device ? `${amountText(asset, amount)} ${where} · updating` : "Private balance: Syncing…") : `${amountText(asset, amount)} ${where}`;
  const button = el<HTMLButtonElement>(`${name}-submit`);
  if (button.dataset["busy"] === "true") return;
  // Each operation enables itself once its keys are in and (the web app) the first sync has brought the tree state.
  const keysReady = keys === undefined || keys.phase === "ready" || (keys.phase !== "failed" && (keys.ready ?? []).includes(name));
  const loadingLine = document.querySelector<HTMLElement>(`[data-keys-loading="${name}"]`);
  if (loadingLine) loadingLine.hidden = keysReady || keys?.phase === "failed";
  const ready = keysReady && (!device || synced());
  button.disabled = !ready;
  if (!ready) {
    button.querySelector("[data-label]")!.textContent = keys?.phase === "failed" ? "Not ready" : "Preparing…";
    return;
  }
  const base = baseUnits(name);
  button.querySelector("[data-label]")!.textContent = base ? `${LABELS[name]} ${amountText(asset, base)}` : LABELS[name];
}

/** The amount field in base units, or undefined while it is not a valid amount. */
function baseUnits(name: Operation): string | undefined {
  try {
    return parseUnits(field(name, "amount").value, decimalsOf(field(name, "asset").value || "SOL"));
  } catch {
    return undefined;
  }
}

function resetForm(name: Operation): void {
  const card = el(`screen-${name}`);
  card.querySelector<HTMLElement>(`[data-form="${name}"]`)!.hidden = false;
  card.querySelector<HTMLElement>(`[data-done="${name}"]`)!.hidden = true;
}

/** The result card: confirmed, or pending when the outcome is not known yet. */
function done(name: Operation, args: { asset: string; amount: string; to: string }, pending: string | undefined): void {
  const card = el(`screen-${name}`);
  const result = card.querySelector<HTMLElement>(`[data-done="${name}"]`)!;
  const what = amountText(args.asset, args.amount);
  const titles: Record<Operation, string> = { send: "Sent", shield: "Made private", unshield: "Withdrawn" };
  const lines: Record<Operation, string> = { send: `${what} to ${short(args.to)}`, shield: `${what} is now in your private balance`, unshield: `${what} sent to ${short(args.to)}` };
  const texts: Record<Operation, string> = {
    send: "The chain shows that a B2 transfer happened. It does not show you, the receiver, the amount or the token.",
    shield: "This step was public: the chain shows your public account, the amount and the token. What you do with the funds from here is hidden.",
    unshield: "",
  };
  result.classList.toggle("pending", pending !== undefined);
  result.querySelector("[data-done-title]")!.textContent = pending === undefined ? titles[name] : "Pending";
  result.querySelector("[data-done-line]")!.textContent = lines[name];
  result.querySelector("[data-done-text]")!.textContent = pending ?? texts[name];
  card.querySelector<HTMLElement>(`[data-form="${name}"]`)!.hidden = true;
  result.hidden = false;
}

/** Runs an operation with the amount field converted to base units; an amount that does not parse is refused here. */
async function operation(name: Operation, run: (amount: string) => Promise<Answer<{ signature: string }>>): Promise<void> {
  clearError();
  const button = el<HTMLButtonElement>(`${name}-submit`);
  const label = button.querySelector("[data-label]")!;
  const asset = field(name, "asset").value;
  let amount: string;
  try {
    amount = parseUnits(field(name, "amount").value, decimalsOf(asset));
  } catch (refused) {
    if (!(refused instanceof AmountError)) throw refused;
    error(refused.message);
    el("error").dataset["code"] = "AMOUNT_FORMAT";
    return;
  }
  const args = { asset, amount, to: name === "shield" ? address : field(name, "to").value.trim() };
  busy++;
  button.disabled = true;
  button.dataset["busy"] = "true";
  label.textContent = "Making the proof…";
  try {
    const result = await run(amount);
    if (result.ok) {
      status(`${name}: confirmed ${result.value.signature}`);
      done(name, args, undefined);
    } else if (result.code === "CONFIRM_UNKNOWN") {
      status(`${name}: pending ${result.signature ?? ""}`);
      done(name, args, result.message);
    } else {
      error(result.message);
      el("error").dataset["code"] = result.code;
    }
  } finally {
    busy--;
    button.disabled = false;
    button.dataset["busy"] = "false";
    formLine(name);
  }
}

const SYNC_TEXT: Record<string, string> = { syncing: "Syncing", synced: "In sync", failed: "Sync failed" };
/** The engine's last sync phase and its tooltip; `progress` while a sync reports one (the web app). */
let engineSync: { phase: string; title: string; progress?: string } = { phase: "", title: "" };

/** The header's sync status: "Syncing" (with "NN% · about N s left" when reported) until the first sync's balances are on screen, then the engine's phase. */
function paintSync(): void {
  const phase = firstSync === "pending" || settling ? "syncing" : engineSync.phase;
  const node = el("sync-status");
  // No percentage and no time estimate: "Syncing", and on Home a spinner with "Updating…" until the first sync's balances are in.
  node.textContent = SYNC_TEXT[phase] ?? "";
  node.title = phase === engineSync.phase ? engineSync.title : "";
  node.dataset["phase"] = phase;
  const updating = device && (firstSync === "pending" || settling);
  el("home-updating").hidden = !updating;
  if (!updating) {
    window.clearTimeout(slowTimer);
    slowTimer = undefined;
    el("home-slow").hidden = true;
  } else if (slowTimer === undefined && el("home-slow").hidden) {
    slowTimer = window.setTimeout(() => {
      if (firstSync === "pending" || settling) el("home-slow").hidden = false;
    }, 10_000);
  }
}
/** After 10 seconds of a first sync, Home adds "This can take a moment the first time." */
let slowTimer: number | undefined;

b2.onEvent((event) => {
  if (event["type"] === "deposits") {
    const before = new Set(deposits.filter((entry) => entry.step === "done").map((entry) => entry.index));
    deposits = (event["deposits"] as Deposit[]) ?? [];
    paintDeposits();
    if (deposits.some((entry) => entry.step === "done" && !before.has(entry.index)) && synced()) void refreshPrivate();
  } else if (event["type"] === "assets") {
    assets = (event["assets"] as AssetInfo[]) ?? [NATIVE];
    if (WALLET_SCREENS.includes(current)) show(current);
  } else if (event["type"] === "sync") {
    const phase = String(event["phase"]);
    const percent = typeof event["percent"] === "number" ? event["percent"] : undefined;
    const eta = typeof event["etaSeconds"] === "number" ? event["etaSeconds"] : undefined;
    const progress = percent === undefined ? undefined : `${percent}%${eta === undefined ? "" : ` · about ${duration(eta)} left`}`;
    engineSync = { phase, title: phase === "synced" ? `${event["transactions"]} tree transactions` : phase === "failed" ? String(event["message"] ?? "") : "", ...(progress ? { progress } : {}) };
    syncing = phase === "syncing";
    const replaySeconds = typeof event["replaySeconds"] === "number" ? event["replaySeconds"] : undefined;
    if (phase === "synced" && firstSync === "pending") void firstSyncDone();
    else if (phase === "failed" && (firstSync === "pending" || (firstSync === "failed" && replaySeconds !== undefined))) {
      firstSync = "failed";
      syncFailed(String(event["message"] ?? "The sync failed."), replaySeconds);
    } else if (phase === "synced" && firstSync === "failed") void firstSyncDone();
    else if (phase === "synced" && current === "activity") void activity();
    paintSync();
  } else if (event["type"] === "operation") {
    status(`${event["operation"]}: ${event["phase"]}${event["signature"] ? ` ${event["signature"]}` : ""}`);
    el("operation-status").dataset["phase"] = String(event["phase"]);
  } else if (event["type"] === "rpc") {
    const node = el("rpc-status");
    node.textContent = event["state"] === "down" ? String(event["message"] ?? "Cannot reach the RPC.") : "";
    node.hidden = event["state"] !== "down";
    node.dataset["state"] = String(event["state"]);
  } else if (event["type"] === "prover") {
    const node = el("prover-status");
    node.textContent = event["state"] === "unavailable" ? String(event["message"] ?? "") : "";
    node.hidden = event["state"] !== "unavailable";
    node.dataset["state"] = String(event["state"]);
    if (event["code"]) node.dataset["code"] = String(event["code"]);
    else delete node.dataset["code"];
  } else if (event["type"] === "keys") {
    keys = { phase: String(event["phase"]), percent: Number(event["percent"] ?? 0), ...(event["message"] ? { message: String(event["message"]) } : {}), ...(Array.isArray(event["ready"]) ? { ready: (event["ready"] as unknown[]).map(String) } : {}) };
    paintKeys();
  } else if (event["type"] === "lock" && event["locked"] === false) {
    startFirstSync();
  } else if (event["type"] === "lock" && event["locked"] === true) {
    firstSync = "none";
    deposits = [];
    shownDeposit = undefined;
    paintDeposits();
    stopTicks();
    syncFailed(undefined);
    if (WALLET_SCREENS.includes(current) || current === "add-funds") show("unlock");
  }
});

/** A copy button's label reads "Copied" for 1.6 seconds. */
function copy(button: HTMLElement, text: string, ms = 1600): void {
  void navigator.clipboard.writeText(text);
  const label = button.querySelector<HTMLElement>("[data-copy-label]")!;
  const before = label.dataset["text"] ?? label.textContent ?? "";
  label.dataset["text"] = before;
  label.textContent = "Copied";
  window.clearTimeout(Number(label.dataset["timer"] ?? 0));
  label.dataset["timer"] = String(window.setTimeout(() => (label.textContent = before), ms));
}

/** A wallet was created, imported or derived on this device: "Save your private key" first for a new one, else Home. */
function landed(answer: Answer<{ address: string }>, saveKey: boolean, derived = false): boolean {
  if (!answer.ok) {
    error(answer.message);
    el("error").dataset["code"] = answer.code;
    return false;
  }
  address = answer.value.address;
  walletState.kind = "device";
  walletState.backedUp = false;
  walletState.derived = derived;
  if (saveKey) showSaveKey();
  else show("home");
  return true;
}

/** Runs a button's action once: disabled, with `busyLabel` on it, until it answers. */
async function pressing(id: string, busyLabel: string, run: () => Promise<unknown>): Promise<void> {
  const button = el<HTMLButtonElement>(id);
  if (button.disabled) return;
  const label = button.querySelector("span") ?? button;
  const before = label.textContent;
  button.disabled = true;
  label.textContent = busyLabel;
  clearError();
  try {
    await run();
  } finally {
    button.disabled = false;
    label.textContent = before;
  }
}

if (device) {
  // The entry screen: Create wallet, Import wallet, and Continue with each installed Wallet Standard wallet.
  document.querySelector("[data-testid='screen-onboarding'] .solo-head p")?.remove();
  el("onboarding-create").querySelector("span")!.textContent = "Create wallet";
  el("onboarding-restore").textContent = "Import wallet";
  el("onboarding-import-hint").hidden = false;
  const paintWallets = () => {
    const names = b2.walletNames?.() ?? [];
    const link = el("onboarding-connect");
    link.hidden = names.length === 0;
    link.textContent = `Continue with ${names.join(" / ")}`;
    const list = el("onboarding-wallets");
    list.replaceChildren(
      ...names.map((name) => {
        const button = document.createElement("button");
        button.className = "connect-link";
        button.dataset["testid"] = "onboarding-wallet";
        button.dataset["wallet"] = name;
        button.textContent = name;
        button.addEventListener("click", () => void continueWith(name));
        return button;
      }),
    );
    if (names.length < 2) list.hidden = true;
  };
  const continueWith = (name: string) =>
    pressing("onboarding-connect", `Waiting for ${name}…`, async () => {
      el("onboarding-wallets").hidden = true;
      landed(await b2.continueWith!({ name }), true, true);
    });
  b2.onWallets?.(paintWallets);
  paintWallets();
  el("onboarding-connect").addEventListener("click", () => {
    const names = b2.walletNames?.() ?? [];
    if (names.length === 1) void continueWith(names[0]!);
    else el("onboarding-wallets").hidden = !el("onboarding-wallets").hidden;
  });
  el("onboarding-create").addEventListener("click", () => void pressing("onboarding-create", "Creating…", async () => void landed(await b2.createDevice!(), true)));
  el("onboarding-restore").addEventListener("click", () => {
    importMode("new");
    show("import");
  });
} else {
  el("onboarding-create").addEventListener("click", () => show("create"));
  el("onboarding-restore").addEventListener("click", () => show("restore"));
}

/** Import: a new wallet on this device, or ("replace") the key of the locked password wallet whose password is forgotten. */
let importing: "new" | "replace" = "new";
function importMode(mode: "new" | "replace"): void {
  importing = mode;
  document.querySelector("[data-testid='screen-import'] .solo-title")!.textContent = mode === "replace" ? "Import your private key" : "Import wallet";
  el<HTMLTextAreaElement>("import-secret").value = "";
  void checkImport();
}

/** Import's field: a private key or a recovery phrase, recognised as it is typed. */
let importCheck = 0;
async function checkImport(): Promise<boolean> {
  const secret = el<HTMLTextAreaElement>("import-secret").value;
  const check = ++importCheck;
  const answer = b2.checkSecret ? await b2.checkSecret({ secret }) : undefined;
  if (check !== importCheck || !answer?.ok) return false;
  const { kind, valid, message } = answer.value;
  const line = el("import-message");
  const wrap = document.querySelector<HTMLElement>("[data-import-input]")!;
  line.textContent = valid ? (kind === "phrase" ? `Recovery phrase · ${secret.trim().split(/\s+/).length} words` : "Private key") : (message ?? "");
  line.dataset["state"] = valid ? "valid" : message ? "invalid" : "";
  wrap.dataset["invalid"] = String(!valid && message !== null);
  el<HTMLButtonElement>("import-submit").disabled = !valid;
  return valid;
}
el("import-secret").addEventListener("input", () => void checkImport());
el("import-paste").addEventListener("click", async () => {
  const text = await navigator.clipboard.readText().catch(() => "");
  if (!text) return;
  el<HTMLTextAreaElement>("import-secret").value = text.trim();
  await checkImport();
});
el("import-back").addEventListener("click", () => {
  el<HTMLTextAreaElement>("import-secret").value = "";
  show(importing === "replace" ? "unlock" : "onboarding");
});
el("import-submit").addEventListener("click", () =>
  void pressing("import-submit", "Importing…", async () => {
    if (!(await checkImport())) return;
    const field = el<HTMLTextAreaElement>("import-secret");
    const secret = field.value;
    if (importing === "replace") {
      const answer = await b2.replacePassword!({ secret });
      if (!answer.ok) {
        error(answer.message);
        el("error").dataset["code"] = answer.code;
        return;
      }
      field.value = "";
      address = answer.value.address;
      walletState.kind = "device";
      walletState.backedUp = true;
      await readWallet();
      show("home");
      return;
    }
    field.value = "";
    if (!landed(await b2.importWallet!({ secret }), false)) {
      field.value = secret;
      await checkImport();
    }
  }),
);

el("unlock-device").addEventListener("click", () =>
  void pressing("unlock-device", "Waiting for Face ID / Touch ID…", async () => {
    const answer = await value(b2.unlockDevice!());
    if (!answer) return;
    address = answer.address;
    show("home");
  }),
);
el("remove-password").addEventListener("click", () =>
  void pressing("remove-password", "Saving…", async () => {
    if ((await value(b2.removePassword!())) === undefined) return;
    await readWallet();
    show("home");
  }),
);
el("keep-password").addEventListener("click", async () => {
  await value(b2.keepPassword!());
  show("home");
});
el("create-back").addEventListener("click", () => show("onboarding"));
el("restore-back").addEventListener("click", () => show("onboarding"));

el("create-submit").addEventListener("click", async () => {
  const password = input("create-password");
  const repeat = input("create-password-repeat");
  if (password.value !== repeat.value) return error("The passwords differ.");
  const created = await value(b2.create({ password: password.value }));
  password.value = "";
  repeat.value = "";
  if (!created) return;
  address = created.address;
  el("phrase").textContent = created.phrase;
  show("phrase");
});

el("phrase-confirm").addEventListener("click", () => {
  el("phrase").textContent = "";
  show("home");
});

el("restore-submit").addEventListener("click", async () => {
  const phrase = el<HTMLTextAreaElement>("restore-phrase");
  const password = input("restore-password");
  const request = b2.restore({ phrase: phrase.value, password: password.value });
  phrase.value = "";
  password.value = "";
  const restored = await value(request);
  if (!restored) return;
  address = restored.address;
  show("home");
});

el("unlock-submit").addEventListener("click", async () => {
  const password = input("unlock-password");
  const unlocked = await value(b2.unlock({ password: password.value }));
  password.value = "";
  if (!unlocked) return;
  address = unlocked.address;
  // The web app offers to drop the password once it is in; declining keeps today's behaviour.
  show(device && b2.removePassword ? "stay-signed-in" : "home");
});
for (const id of ["unlock-password", "create-password-repeat", "restore-password"]) {
  input(id).addEventListener("keydown", (event) => {
    if (event.key === "Enter") el(id.replace(/-password(-repeat)?$/, "-submit")).click();
  });
}

for (const screen of WALLET_SCREENS) el(`nav-${screen}`).addEventListener("click", () => show(screen));

// ---- Add funds: private deposits (the web app) ---------------------------------------------

interface DepositRefundPrompt {
  defaultAddress: string;
  amount: string;
  reason: "wrong-amount" | "expired";
}
interface Deposit {
  index: number;
  amount: string;
  value: string;
  address: string;
  deadline: number;
  step: "waiting" | "received" | "done" | "returned";
  reason?: string;
  busy?: string;
  signature?: string;
  refundConfirm?: DepositRefundPrompt;
}
let deposits: Deposit[] = [];
/** The deposit Add funds shows; undefined: the amount form. */
let shownDeposit: number | undefined;
let privateDepositEnabled = false;
const solText = (lamportsValue: string) => amountText("SOL", lamportsValue);
const STEP_TEXT: Record<Deposit["step"], string> = { waiting: "Waiting for your payment", received: "Adding to your private balance", done: "Done", returned: "Deposit returned to sender" };

function addTab(tab: "private" | "public"): void {
  for (const button of all<HTMLElement>("[data-add-tab]")) button.setAttribute("aria-selected", String(button.dataset["addTab"] === tab));
  for (const panel of all<HTMLElement>("[data-add-panel]")) panel.hidden = panel.dataset["addPanel"] !== tab;
}

function openAddFunds(index?: number): void {
  shownDeposit = index;
  show("add-funds");
}

function enterAddFunds(visit: number): void {
  addTab("private");
  paintDeposits();
  void addQuote().then(paintDeposits);
  void value(b2.publicAccount(), visit).then((account) => {
    if (!account || visit !== entered) return;
    publicAddress = account.address;
    el("add-solana-address").textContent = account.address;
    const qr = el("add-solana-qr");
    qr.hidden = !b2.qr;
    if (b2.qr) qr.innerHTML = b2.qr(account.address);
  });
}

let quoteTimer: number | undefined;
async function addQuote(): Promise<void> {
  if (!b2.depositQuote) return;
  const amount = input("add-amount").value;
  const answer = await b2.depositQuote({ amount });
  if (input("add-amount").value !== amount) return;
  const start = el<HTMLButtonElement>("add-start");
  if (!answer.ok) {
    el("add-quote").textContent = answer.message;
    start.disabled = true;
    return;
  }
  const quote = answer.value;
  localnet = quote.localnet === true;
  el("add-limits").textContent = quote.min ? `Between ${quote.min} and ${quote.max} SOL.` : "";
  el("add-quote").textContent = quote.message ?? (quote.get ? `You get ${quote.get} SOL private · fee ${quote.fee} SOL` : "");
  start.disabled = !quote.get;
}

function paintDeposits(): void {
  const card = el("home-deposit-card");
  const open = deposits.find((entry) => entry.step === "waiting" || entry.step === "received");
  card.hidden = !open;
  if (open) {
    card.dataset["index"] = String(open.index);
    card.querySelector("[data-deposit-card-text]")!.textContent = `${solText(open.amount)} · ${open.busy ?? STEP_TEXT[open.step]}`;
  }
  const deposit = deposits.find((entry) => entry.index === shownDeposit);
  el("add-form").hidden = deposit !== undefined;
  el("add-pay").hidden = !deposit || deposit.step !== "waiting" || !deposit.address;
  el("add-progress").hidden = !deposit;
  if (!deposit) return;
  el("add-pay-amount").textContent = solText(deposit.amount).replace(/ SOL$/, "");
  if (el("add-address").textContent !== deposit.address) {
    el("add-address").textContent = deposit.address;
    const qr = el("add-qr");
    qr.hidden = !b2.qr || !deposit.address;
    if (b2.qr && deposit.address) qr.innerHTML = b2.qr(deposit.address);
  }
  el("add-pay-localnet").hidden = !b2.depositPay || !localnet;
  const order = ["waiting", "received", "done"];
  const at = deposit.step === "returned" ? -1 : order.indexOf(deposit.step);
  const states: [string, number][] = [["add-step-received", 1], ["add-step-adding", 1], ["add-step-done", 2]];
  for (const [id, needed] of states) el(id).dataset["state"] = at > needed || (at === needed && id !== "add-step-adding") ? "done" : at === needed ? "active" : "pending";
  const prompt = el("add-refund-prompt");
  if (deposit.refundConfirm) {
    if (prompt.hidden) el<HTMLInputElement>("add-refund-address").value = deposit.refundConfirm.defaultAddress;
    prompt.hidden = false;
  } else {
    prompt.hidden = true;
  }
  el("add-returned").hidden = deposit.step !== "returned";
  el("add-returned").textContent = deposit.step === "returned" ? `Deposit returned to sender. ${deposit.reason ?? ""}`.trim() : "";
  el("add-busy").hidden = !deposit.busy;
  el("add-busy").textContent = deposit.busy ?? "";
  el("add-new").hidden = deposit.step !== "done" && deposit.step !== "returned";
  paintCountdown();
}

function paintCountdown(): void {
  const deposit = deposits.find((entry) => entry.index === shownDeposit);
  const left = deposit && deposit.deadline ? Math.max(0, Math.round((deposit.deadline - Date.now()) / 1000)) : 0;
  el("add-countdown").textContent = deposit?.step === "waiting" && deposit.deadline ? `Pay within ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "";
}
window.setInterval(() => {
  if (current === "add-funds") paintCountdown();
}, 1000);

/** The web app on localnet: the "Localnet: pay deposit" buttons. */
let localnet = false;
for (const button of all<HTMLElement>("[data-add-tab]")) button.addEventListener("click", () => addTab(button.dataset["addTab"] as "private" | "public"));
input("add-amount").addEventListener("input", () => {
  window.clearTimeout(quoteTimer);
  quoteTimer = window.setTimeout(() => void addQuote(), 250);
});
el("add-start").addEventListener("click", async () => {
  const button = el<HTMLButtonElement>("add-start");
  button.disabled = true;
  const started = await value(b2.depositStart!({ amount: input("add-amount").value }));
  button.disabled = false;
  if (!started) return;
  if (!deposits.some((entry) => entry.index === started.index)) deposits = [...deposits, started];
  shownDeposit = started.index;
  paintDeposits();
});
el("add-copy").addEventListener("click", () => copy(el("add-copy"), el("add-address").textContent ?? "", 2000));
el("add-solana-copy").addEventListener("click", () => copy(el("add-solana-copy"), publicAddress, 2000));
el("add-pay-localnet").addEventListener("click", () => void value(b2.depositPay!()));
el("add-refund-confirm").addEventListener("click", async () => {
  if (!b2.depositConfirmRefund || shownDeposit === undefined) return;
  const refundTo = el<HTMLInputElement>("add-refund-address").value.trim();
  const result = await b2.depositConfirmRefund({ index: shownDeposit, address: refundTo });
  if (!result.ok) {
    error(result.message);
    return;
  }
  clearError();
  el("add-refund-prompt").hidden = true;
});
el("add-open-shield").addEventListener("click", () => show("shield"));
el("add-new").addEventListener("click", () => openAddFunds(undefined));
el("home-add-funds").addEventListener("click", () => openAddFunds(undefined));
el("receive-deposit").addEventListener("click", () => openAddFunds(undefined));
el("home-deposit-card").addEventListener("click", () => openAddFunds(Number(el("home-deposit-card").dataset["index"])));

function setPrivateDepositVisible(enabled: boolean): void {
  privateDepositEnabled = enabled && Boolean(b2.depositStart);
  el("home-add-funds").hidden = !privateDepositEnabled;
  el("receive-deposit").hidden = !privateDepositEnabled;
}

const goes: [string, Screen][] = [
  ["home-send", "send"], ["home-receive", "receive"], ["home-shield", "shield"], ["home-unshield", "unshield"], ["home-shield-public", "shield"], ["home-activity", "activity"], ["home-more", "activity"],
  ["send-again", "send"], ["send-home", "home"], ["shield-send", "send"], ["shield-again", "shield"], ["unshield-home", "home"], ["unshield-again", "unshield"],
];
for (const [id, screen] of goes) el(id).addEventListener("click", () => show(screen));
const chainSheet = el<HTMLDialogElement>("chain-sheet");
el("home-chain-link").addEventListener("click", () => chainSheet.showModal());
el("chain-close").addEventListener("click", () => chainSheet.close());
/** Home's Refresh: the same sync as Activity's, then Home again. Only this click reads. */
el("home-sync").addEventListener("click", async () => {
  const button = el<HTMLButtonElement>("home-sync");
  const label = button.querySelector("[data-label]")!;
  button.disabled = true;
  label.textContent = "Syncing";
  busy++;
  try {
    await value(b2.syncStatus({ sync: true }));
    const entries = await value(b2.history());
    if (entries) absorb(entries);
  } finally {
    busy--;
    button.disabled = false;
    label.textContent = "Refresh";
  }
  if (current === "home") show("home");
});
el("activity-refresh").addEventListener("click", async () => {
  await value(b2.syncStatus({ sync: true }));
  await activity();
});
el("sync-retry").addEventListener("click", async () => {
  const button = el<HTMLButtonElement>("sync-retry");
  button.disabled = true;
  try {
    await value(b2.syncStatus({ sync: true }));
  } finally {
    button.disabled = false;
  }
});
el("sync-replay").addEventListener("click", async () => {
  if (!b2.replay) return;
  syncFailed(undefined);
  firstSync = "pending";
  paintSync();
  await value(b2.replay());
});
for (const name of OPERATIONS) {
  el(`${name}-keys-retry`).addEventListener("click", () => {
    if (b2.prepare) void value(b2.prepare());
  });
}
el("home-copy-solana").addEventListener("click", () => copy(el("home-copy-solana"), publicAddress, 2000));
el("receive-solana-copy").addEventListener("click", () => copy(el("receive-solana-copy"), publicAddress, 2000));
el("receive-copy").addEventListener("click", () => copy(el("receive-copy"), address, 2000));
el("unshield-own").addEventListener("click", () => {
  if (publicAddress) field("unshield", "to").value = publicAddress;
});

for (const name of OPERATIONS) {
  field(name, "asset").addEventListener("change", () => formLine(name));
  field(name, "amount").addEventListener("input", () => formLine(name));
}
el("unshield-self-rescue").addEventListener("change", () => formLine("unshield"));

function isSolanaAddress(text: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return false;
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  const digits: number[] = [];
  for (const ch of text.slice(zeros)) {
    let carry = BASE58_CHARS.indexOf(ch);
    if (carry < 0) return false;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i]! * 58;
      digits[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      digits.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return zeros + digits.length === 32;
}

function checkSendTo(): void {
  const solana = isSolanaAddress(el<HTMLInputElement>("send-to").value.trim());
  el("send-solana-detected").hidden = !solana;
  el("send-b2-hint").hidden = solana;
}
el("send-to").addEventListener("input", checkSendTo);
el("send-solana-privately").addEventListener("click", () => {
  const to = el<HTMLInputElement>("send-to").value.trim();
  if (!to) return;
  el<HTMLInputElement>("send-to").value = "";
  checkSendTo();
  sendPrivately.openTo(to);
});
el("send-solana-withdraw").addEventListener("click", () => {
  const to = el<HTMLInputElement>("send-to").value.trim();
  if (!to) return;
  el<HTMLInputElement>("send-to").value = "";
  checkSendTo();
  show("unshield");
  el<HTMLInputElement>("unshield-to").value = to;
});
el("send-submit").addEventListener("click", () =>
  operation("send", (amount) => b2.send({ to: el<HTMLInputElement>("send-to").value.trim(), asset: el<HTMLSelectElement>("send-asset").value, amount })),
);
el("shield-submit").addEventListener("click", () => operation("shield", (amount) => b2.shield({ asset: el<HTMLSelectElement>("shield-asset").value, amount })));
el("unshield-submit").addEventListener("click", () =>
  operation("unshield", (amount) =>
    b2.unshield({ to: el<HTMLInputElement>("unshield-to").value.trim(), asset: el<HTMLSelectElement>("unshield-asset").value, amount, ...(el<HTMLInputElement>("unshield-self-rescue").checked ? { selfRescue: true } : {}) }),
  ),
);
const lock = async () => {
  await value(b2.lock());
  show("unlock");
};
el("settings-lock").addEventListener("click", lock);
el("header-lock").addEventListener("click", lock);
el("settings-rpc-save").addEventListener("click", async () => {
  const saved = await value(b2.settings({ rpcUrl: el<HTMLInputElement>("settings-rpc").value.trim() }));
  if (saved) {
    const rpc = saved.rpcUrl || "the default RPC";
    status(`RPC set to ${rpc}; unlock again to use it`);
    document.querySelector("[data-settings-saved]")!.textContent = `RPC set to ${rpc}; unlock again to use it.`;
  }
});
// The private key and the recovery phrase, each blurred behind "Tap to reveal", with Copy: the backup sheet and "Save your private key".
type SecretName = "key" | "phrase";
const BASE58_CHARS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A stand-in of the right shape under the blur, never the value. */
function decoy(name: SecretName): string {
  const random = crypto.getRandomValues(new Uint8Array(name === "key" ? 44 : 24));
  if (name === "key") return Array.from(random, (byte) => BASE58_CHARS[byte % BASE58_CHARS.length]).join("");
  return Array.from(random, (byte) => "abcdefghijklmnopqrstuvwxyz".slice(byte % 20, (byte % 20) + 3 + (byte % 5))).join(" ");
}
function secretsView(root: HTMLElement): { reset(): void } {
  let secrets: { privateKey: string; phrase: string } | undefined;
  const value = (name: SecretName) => root.querySelector<HTMLElement>(`[data-secret-value="${name}"]`)!;
  const reveal = (name: SecretName) => root.querySelector<HTMLElement>(`[data-reveal="${name}"]`)!;
  const message = root.querySelector<HTMLElement>("[data-secrets-message]")!;
  const tab = (name: SecretName) => {
    for (const node of root.querySelectorAll<HTMLElement>("[data-secrets-tab]")) node.setAttribute("aria-selected", String(node.dataset["secretsTab"] === name));
    for (const node of root.querySelectorAll<HTMLElement>("[data-secrets-panel]")) node.hidden = node.dataset["secretsPanel"] !== name;
  };
  const load = async () => {
    if (secrets) return secrets;
    const answer = await b2.backupSecrets!();
    if (!answer.ok) {
      message.textContent = answer.message;
      return undefined;
    }
    secrets = answer.value;
    return secrets;
  };
  const text = (loaded: { privateKey: string; phrase: string }, name: SecretName) => (name === "key" ? loaded.privateKey : loaded.phrase);
  for (const node of root.querySelectorAll<HTMLElement>("[data-secrets-tab]")) node.addEventListener("click", () => tab(node.dataset["secretsTab"] as SecretName));
  for (const name of ["key", "phrase"] as const) {
    reveal(name).addEventListener("click", async () => {
      const loaded = await load();
      if (!loaded) return;
      value(name).textContent = text(loaded, name);
      value(name).dataset["revealed"] = "true";
      reveal(name).hidden = true;
    });
  }
  for (const node of root.querySelectorAll<HTMLElement>("[data-copy-secret]")) {
    node.addEventListener("click", async () => {
      const loaded = await load();
      if (loaded) copy(node, text(loaded, node.dataset["copySecret"] as SecretName), 2000);
    });
  }
  return {
    reset() {
      secrets = undefined;
      for (const name of ["key", "phrase"] as const) {
        value(name).textContent = decoy(name);
        value(name).dataset["revealed"] = "false";
        reveal(name).hidden = false;
      }
      message.textContent = "";
      tab("key");
    },
  };
}

// The backup sheet: "I saved it" ends the banner.
const backupSheet = el<HTMLDialogElement>("backup-sheet");
const backupView = secretsView(backupSheet);
backupView.reset();
function openBackup(): void {
  backupView.reset();
  el<HTMLInputElement>("backup-saved").checked = walletState.backedUp;
  backupSheet.showModal();
}
el("backup-saved").addEventListener("change", async () => {
  if (!el<HTMLInputElement>("backup-saved").checked || walletState.backedUp) return;
  if ((await b2.setBackedUp?.())?.ok) {
    walletState.backedUp = true;
    el("backup-banner").hidden = true;
  }
});
el("backup-close").addEventListener("click", () => backupSheet.close());
backupSheet.addEventListener("close", () => backupView.reset());
el("backup-banner").addEventListener("click", openBackup);
el("settings-derived-notice").addEventListener("click", openBackup);
el("settings-backup").addEventListener("click", openBackup);

// "Save your private key", once, right after Create (and Continue with a wallet): Continue ends the banner, Skip keeps it.
const saveKeyView = secretsView(document.querySelector<HTMLElement>('[data-secrets="savekey"]')!);
saveKeyView.reset();
function showSaveKey(): void {
  saveKeyView.reset();
  el<HTMLInputElement>("savekey-saved").checked = false;
  el<HTMLButtonElement>("savekey-continue").disabled = true;
  show("save-key");
}
el("savekey-saved").addEventListener("change", () => (el<HTMLButtonElement>("savekey-continue").disabled = !el<HTMLInputElement>("savekey-saved").checked));
el("savekey-continue").addEventListener("click", () =>
  void pressing("savekey-continue", "Saving…", async () => {
    if (!el<HTMLInputElement>("savekey-saved").checked) return;
    if (!(await b2.setBackedUp?.())?.ok) return;
    walletState.backedUp = true;
    saveKeyView.reset();
    show("home");
  }),
);
el("savekey-skip").addEventListener("click", () => {
  saveKeyView.reset();
  show("home");
});

// An old password wallet: "Use a different wallet" removes it after a ticked confirmation; a stored Send privately transfer stays.
const differentSheet = el<HTMLDialogElement>("different-sheet");
el("unlock-different").addEventListener("click", async () => {
  const state = (await b2.syncStatus()) as Answer<{ move?: { active?: boolean } | null }>;
  el("different-transfer").hidden = !(state.ok && state.value.move?.active);
  el<HTMLInputElement>("different-check").checked = false;
  el<HTMLButtonElement>("different-confirm").disabled = true;
  el("different-message").textContent = "";
  differentSheet.showModal();
});
el("different-check").addEventListener("change", () => (el<HTMLButtonElement>("different-confirm").disabled = !el<HTMLInputElement>("different-check").checked));
el("different-cancel").addEventListener("click", () => differentSheet.close());
el("different-confirm").addEventListener("click", async () => {
  if (!el<HTMLInputElement>("different-check").checked || !b2.forgetWallet) return;
  el<HTMLButtonElement>("different-confirm").disabled = true;
  const answer = await b2.forgetWallet();
  if (!answer.ok) {
    el("different-message").textContent = answer.message;
    el<HTMLButtonElement>("different-confirm").disabled = false;
    return;
  }
  differentSheet.close();
  address = "";
  publicAddress = "";
  delete homeSol.private;
  delete homeSol.public;
  walletState.kind = null;
  walletState.backedUp = false;
  walletState.derived = false;
  show("onboarding");
});
el("unlock-forgot").addEventListener("click", () => {
  importMode("replace");
  show("import");
});

// Optional protection: each switch asks the platform authenticator before it changes.
for (const [id, key] of [["settings-require-uv", "requireUV"], ["settings-lock-close", "lockOnClose"]] as const) {
  el<HTMLInputElement>(id).addEventListener("change", async () => {
    const box = el<HTMLInputElement>(id);
    const wanted = box.checked;
    box.disabled = true;
    const answer = await b2.setProtection?.({ [key]: wanted });
    box.disabled = false;
    if (!answer?.ok) {
      box.checked = !wanted;
      if (answer) error(answer.message);
      return;
    }
    el<HTMLInputElement>("settings-require-uv").checked = answer.value.requireUV;
    el<HTMLInputElement>("settings-lock-close").checked = answer.value.lockOnClose;
  });
}

// Sign out: only once the user ticks that they have the private key.
const signoutSheet = el<HTMLDialogElement>("signout-sheet");
el("settings-signout").addEventListener("click", () => {
  el<HTMLInputElement>("signout-check").checked = false;
  el<HTMLButtonElement>("signout-confirm").disabled = true;
  el("signout-message").textContent = "";
  signoutSheet.showModal();
});
el("signout-check").addEventListener("change", () => (el<HTMLButtonElement>("signout-confirm").disabled = !el<HTMLInputElement>("signout-check").checked));
el("signout-cancel").addEventListener("click", () => signoutSheet.close());
el("signout-confirm").addEventListener("click", async () => {
  if (!el<HTMLInputElement>("signout-check").checked || !b2.removeWallet) return;
  el<HTMLButtonElement>("signout-confirm").disabled = true;
  const answer = await b2.removeWallet();
  if (!answer.ok) {
    el("signout-message").textContent = answer.message;
    el<HTMLButtonElement>("signout-confirm").disabled = false;
    return;
  }
  signoutSheet.close();
  address = "";
  publicAddress = "";
  delete homeSol.private;
  delete homeSol.public;
  walletState.kind = null;
  walletState.backedUp = false;
  walletState.derived = false;
  show("onboarding");
});

el("settings-remove").hidden = b2.removeWallet === undefined || device;
el("settings-remove").addEventListener("click", async () => {
  if (!b2.removeWallet || !window.confirm("Remove this wallet from this browser? Only its recovery phrase can bring it back.")) return;
  if ((await value(b2.removeWallet())) !== undefined) show("onboarding");
});

// Mainnet build: the user's own RPC, asked for on first start and checked by the engine.
el("rpc-save").addEventListener("click", async () => {
  const saved = await value(b2.settings({ rpcUrl: el<HTMLInputElement>("rpc-url").value.trim() }));
  if (!saved) return;
  const state = await value(b2.syncStatus());
  show(state?.wallet ? "unlock" : "onboarding");
});

/** The web app only: the Send privately screens and /how-it-works. */
let howItWorks!: ReturnType<typeof attachHowItWorks>;
const sendPrivately = attachSendPrivately(
  b2 as unknown as Parameters<typeof attachSendPrivately>[0],
  (screen) => show(screen as Screen),
  error,
  clearError,
  device ? () => void openWallet() : undefined,
  () => howItWorks.open(true),
);
howItWorks = attachHowItWorks(
  b2,
  (screen) => show(screen),
  () => sendPrivately.open(),
  () => {
    if (device) void openWallet();
    else void b2.syncStatus().then((s) => show(s.ok && s.value.wallet ? "unlock" : "onboarding"));
  },
);
el("nav-how").hidden = !device;

void (async () => {
  const state = (await value(b2.syncStatus())) as ((Awaited<ReturnType<typeof b2.syncStatus>> & { ok: true })["value"] & { network?: string; rpcRequired?: boolean } & SendPrivatelyStatus) | undefined;
  if (state) {
    const node = el("rpc-status");
    node.dataset["state"] = state.rpc;
    node.textContent = state.rpcMessage ?? "";
    node.hidden = state.rpc !== "down";
    el("prover-status").dataset["state"] = state.prover;
    for (const element of all("[data-mainnet]")) element.hidden = state.network !== "mainnet-beta";
    const prepared = (state as { keys?: { phase: string; percent: number; message?: string } | null }).keys;
    if (prepared) {
      keys = prepared;
      paintKeys();
    }
    if (state.network === "mainnet-beta") el("settings-sponsor").dataset["relay"] = "true";
    setPrivateDepositVisible((state as { privateDeposit?: boolean }).privateDeposit === true);
  }
  sendPrivately.initLimits(state?.moveLimits);
  if (howItWorks.isRoute()) howItWorks.open(false);
  else if (state?.rpcRequired) show("rpc");
  else if (sendPrivately.fromStatus(state ?? {})) {
    /* Send privately, resume, or an unfinished transfer. */
  } else if (device) await openWallet();
  else show(state?.unlocked ? "home" : state?.wallet ? "unlock" : "onboarding");
})();
