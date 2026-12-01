import { popover, type Popover } from "./popover.js";
import { qrSvg } from "./qr.js";
import { createTrack, type Station } from "./move-progress.js";
import { formatSol, lamportsOf, paintSol, paintSolFee, solFeeNumber, solNumber } from "./sol-format.js";
import {
  BREAKDOWN,
  FEE_MINIMUM_LINE,
  FEE_NETWORK_LINE,
  FEE_RATES_LOADING,
  FORM,
  HEADINGS,
  KNOWN_PROGRAMS,
  LEVELS,
  LEVEL_COPY,
  RECOMMENDED,
  RECOMMENDED_TAG,
  feeRatesLine,
  feeTransferLine,
  infoLabel,
  type Level,
} from "./send-privately-copy.js";

type Answer<T> = { ok: true; value: T } | { ok: false; code: string; message: string };
interface Quote {
  readonly level: Level;
  readonly entryOnly?: boolean;
  readonly receiver: string;
  readonly parts: number;
  readonly fees: string;
  readonly breakdown: { readonly b2: string; readonly entrySpread: string; readonly exitSpread: string };
}
interface Rates {
  readonly b2: string;
  readonly mm: string;
  readonly total: string;
  readonly maxLamports?: string;
}
interface Started {
  readonly depositAddress: string;
  readonly amount: string;
  readonly deadline: number;
  readonly code: string;
  readonly level: Level;
}
interface MoveState {
  readonly active: boolean;
  readonly depositAddress?: string;
  readonly amount?: string;
  readonly deadline?: number;
  readonly level?: Level;
  readonly phase?: string;
  readonly reason?: "wrong-amount" | "expired";
  readonly delivered?: string;
  readonly parts?: number;
  readonly arrived?: number;
  readonly fees?: string;
  readonly remainingMs?: number;
  readonly localnet?: boolean;
  readonly plan?: readonly { readonly amount: string; readonly dueInMs: number; readonly arrivedAt?: number }[];
  readonly startedAt?: number;
  readonly destination?: string;
}
export interface SendPrivatelyStatus {
  readonly sendPrivately?: boolean;
  readonly wallet?: boolean;
  readonly move?: { readonly active: boolean } | null;
  readonly moveLimits?: { readonly min: string; readonly max: string };
}

interface Api {
  moveQuote?(arg: { amount: string; destination: string; level: Level }): Promise<Answer<Quote>>;
  moveRates?(): Promise<Answer<Rates>>;
  moveStart?(arg: { amount: string; destination: string; level: Level }): Promise<Answer<Started>>;
  moveResume?(arg?: { code?: string }): Promise<Answer<MoveState>>;
  movePay?(): Promise<Answer<null>>;
  moveAdvance?(arg: { ms: number }): Promise<Answer<null>>;
  moveConfirmRefund?(arg: { address: string }): Promise<Answer<null>>;
  moveState?(): Promise<Answer<MoveState>>;
  onEvent(listener: (event: Record<string, unknown>) => void): () => void;
}

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`)!;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function icon(name: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "i");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${name}`);
  svg.append(use);
  return svg;
}

function copy(button: HTMLElement, text: string, ms = 1600): void {
  void navigator.clipboard.writeText(text);
  const label = button.querySelector<HTMLElement>("[data-copy-label]")!;
  const before = label.dataset["text"] ?? label.textContent ?? "";
  label.dataset["text"] = before;
  label.textContent = "Copied";
  window.clearTimeout(Number(label.dataset["timer"] ?? 0));
  label.dataset["timer"] = String(window.setTimeout(() => (label.textContent = before), ms));
}

function minutes(ms: number): string {
  const m = Math.max(0, Math.ceil(ms / 60_000));
  return m <= 1 ? "1 min" : `${m} min`;
}


const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const B2_ADDRESS = /^b2:[1-9A-HJ-NP-Za-km-z]{50,120}$/;
const RETRY_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
const PREPARING = "Preparing your private balance…";

export function attachSendPrivately(b2: Api, show: (screen: string) => void, error: (message: string) => void, clearError: () => void, openWallet?: () => void, openHowItWorks?: () => void): {
  initLimits(moveLimits?: { readonly min: string; readonly max: string }): void;
  fromStatus(state: SendPrivatelyStatus): boolean;
  open(): void;
  openTo(destination: string): void;
} {
  let started: Started | undefined;
  let limits: { min: bigint; max: bigint } | undefined;
  let rates: Rates | undefined;
  let level: Level = RECOMMENDED;
  /** Quotes for the amount `quotesFor` (lamports), by level; a quote does not depend on the address. */
  let quotesFor = "";
  let quotes = new Map<Level, Quote>();
  let pending = new Set<Level>();
  let debounce: number | undefined;
  let retry: number | undefined;
  let retries = 0;
  let loading = false;
  let preparing = false;
  let beforePreparing = "";
  /** An address the engine refused (a program this page does not list). */
  let rejectedTo = "";

  const amountInput = el<HTMLInputElement>("move-amount");
  const toInput = el<HTMLInputElement>("move-to");
  const submit = el<HTMLButtonElement>("move-get-deposit");
  const card = document.querySelector<HTMLElement>("[data-sp-card]")!;
  const quoteBlock = el("move-quote");
  document.querySelector("[data-sp-subtitle]")!.textContent = FORM.subtitle;

  function busy(on: boolean): void {
    el("move-busy").hidden = !on;
  }

  // ---- fields ---------------------------------------------------------------------------------

  /** The typed amount: lamports when valid, a message when not, neither while empty. */
  function amountState(): { lamports?: bigint; message?: string } {
    const typed = amountInput.value.trim();
    if (typed === "") return {};
    if (!/^\d*\.?\d*$/.test(typed) || typed === ".") return { message: FORM.amountFormat };
    const [whole = "", fraction = ""] = typed.split(".");
    if (fraction.length > 4) return { message: FORM.amountDecimals };
    const lamports = BigInt(`${whole || "0"}${fraction.padEnd(9, "0")}`);
    if (lamports === 0n) return { message: FORM.amountMissing };
    if (limits && limits.max < limits.min) return { message: FORM.busy };
    if (limits && lamports < limits.min) return { message: FORM.amountMin(solNumber(limits.min)) };
    if (limits && lamports > limits.max) return { message: FORM.amountMax(solNumber(limits.max)) };
    return { lamports };
  }

  function toState(): { valid: boolean; b2: boolean; message?: string } {
    const typed = toInput.value.trim();
    if (typed === "") return { valid: false, b2: false };
    if (typed.startsWith("b2:")) {
      if (!B2_ADDRESS.test(typed) || typed === rejectedTo) return { valid: false, b2: true, message: "That is not a valid B2 address." };
      return { valid: true, b2: true };
    }
    if (!BASE58.test(typed)) return { valid: false, b2: false, message: FORM.addressInvalid };
    if (KNOWN_PROGRAMS.has(typed) || typed === rejectedTo) return { valid: false, b2: false, message: FORM.addressProgram };
    return { valid: true, b2: false };
  }

  function fieldMessage(which: "amount" | "to", message: string | undefined): void {
    const wrap = document.querySelector<HTMLElement>(`[data-sp-input="${which}"]`)!;
    const line = el(`move-${which}-message`);
    const input = which === "amount" ? amountInput : toInput;
    if (message) {
      wrap.dataset["invalid"] = "true";
      line.dataset["invalid"] = "true";
      input.setAttribute("aria-invalid", "true");
      line.textContent = message;
      return;
    }
    delete wrap.dataset["invalid"];
    delete line.dataset["invalid"];
    input.removeAttribute("aria-invalid");
    line.textContent =
      which === "amount" && limits
        ? limits.max < limits.min
          ? FORM.busy
          : FORM.limits(solNumber(limits.min), solNumber(limits.max))
        : which === "to"
          ? FORM.addressHint
          : "";
  }

  // ---- privacy options ----------------------------------------------------------------------

  const rows = new Map<Level, HTMLElement>();
  const levelPops = new Map<Level, Popover>();
  const feeSections = new Map<Level, HTMLElement>();
  const group = el("move-levels");

  for (const name of LEVELS) {
    const text = LEVEL_COPY[name];
    const info = h("button", { type: "button", class: "sp-info", "aria-label": infoLabel(text.name), "data-testid": `move-info-${name}` }, icon("i-info"));
    const nameLine = h("span", { class: "sp-level-name" }, h("span", { id: `move-level-${name}-name` }, text.name));
    if (name === RECOMMENDED) nameLine.append(h("span", { class: "sp-tag" }, RECOMMENDED_TAG));
    nameLine.append(info);
    const meter = h("span", { class: "sp-meter", "aria-hidden": "true" });
    for (let bar = 1; bar <= 3; bar++) meter.append(h("i", bar <= text.meter ? { class: "on" } : {}));
    const row = h(
      "div",
      { class: "sp-level", role: "radio", "aria-checked": "false", tabindex: "-1", "data-level": name, "data-testid": `move-level-${name}`, "aria-labelledby": `move-level-${name}-name`, "aria-describedby": `move-level-${name}-line` },
      h("span", { class: "sp-dot", "aria-hidden": "true" }),
      h("span", { class: "sp-level-main" }, nameLine, h("span", { class: "sp-level-line", id: `move-level-${name}-line` }, text.line)),
      h("span", { class: "sp-level-side" }, h("span", { class: "sp-time" }, text.time), meter),
    );
    group.append(row);
    rows.set(name, row);

    const fees = h("div", { class: "sp-pop-section" });
    feeSections.set(name, fees);
    const fullLink = h("button", { type: "button", class: "sp-pop-link", "data-testid": `move-pop-${name}-how` }, "Full explanation");
    fullLink.addEventListener("click", (event) => {
      event.stopPropagation();
      levelPops.get(name)?.close();
      openHowItWorks?.();
    });
    const panel = h(
      "div",
      { class: "sp-pop", id: `move-pop-${name}`, "data-testid": `move-pop-${name}` },
      h("div", { class: "sp-pop-section" }, h("p", { class: "sp-pop-h" }, HEADINGS.how), h("p", {}, text.how), fullLink),
      h("div", { class: "sp-pop-section" }, h("p", { class: "sp-pop-h" }, HEADINGS.privacy), h("p", {}, text.privacy)),
      fees,
    );
    card.append(panel);
    levelPops.set(name, popover(info, panel, card));
  }

  const breakdownRows = { b2: h("span"), entry: h("span"), exit: h("span"), total: h("span") };
  const breakdownPanel = h(
    "div",
    { class: "sp-pop", id: "move-pop-fees", "data-testid": "move-pop-fees" },
    h("p", { class: "sp-pop-h" }, BREAKDOWN.title),
    ...(["b2", "entry", "exit", "total"] as const).map((key) => h("p", { class: key === "total" ? "sp-pop-row total" : "sp-pop-row" }, h("span", {}, BREAKDOWN[key]), breakdownRows[key])),
  );
  card.append(breakdownPanel);
  const breakdownInfo = h("button", { type: "button", class: "sp-info", "aria-label": BREAKDOWN.title, "data-testid": "move-info-fees" }, icon("i-info"));
  quoteBlock.querySelector(".sp-quote-line")!.append(breakdownInfo);
  popover(breakdownInfo, breakdownPanel, card);

  function selectLevel(next: Level, focus = false): void {
    level = next;
    for (const [name, row] of rows) {
      const on = name === next;
      row.setAttribute("aria-checked", String(on));
      row.tabIndex = on ? 0 : -1;
    }
    if (focus) rows.get(next)!.focus();
    paint();
  }

  group.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest(".sp-info")) return;
    const row = target.closest<HTMLElement>(".sp-level");
    if (row) selectLevel(row.dataset["level"] as Level);
  });
  group.addEventListener("keydown", (event) => {
    const at = LEVELS.indexOf(level);
    const moves: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
    if (event.key in moves) {
      event.preventDefault();
      selectLevel(LEVELS[(at + moves[event.key]! + LEVELS.length) % LEVELS.length]!, true);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      selectLevel(event.key === "Home" ? LEVELS[0]! : LEVELS.at(-1)!, true);
    } else if ((event.key === " " || event.key === "Enter") && (event.target as HTMLElement).classList.contains("sp-level")) {
      event.preventDefault();
      selectLevel((event.target as HTMLElement).dataset["level"] as Level);
    }
  });

  // ---- quotes and fees ----------------------------------------------------------------------

  function paintFees(): void {
    const amount = amountState();
    const to = toState();
    const valid = amount.lamports !== undefined && to.valid && !to.b2;
    const key = amount.lamports !== undefined ? `${amount.lamports}:sol` : "";
    for (const name of LEVELS) {
      const section = feeSections.get(name)!;
      const lines = [rates ? feeRatesLine(rates) : FEE_RATES_LOADING, FEE_MINIMUM_LINE, FEE_NETWORK_LINE];
      const quote = valid && quotesFor === key ? quotes.get(name) : undefined;
      const transfer = quote ? h("p", { "data-testid": `move-pop-${name}-transfer` }, feeTransferLine({ fees: solFeeNumber(lamportsOf(quote.fees)), receiver: solNumber(lamportsOf(quote.receiver)) })) : undefined;
      section.replaceChildren(h("p", { class: "sp-pop-h" }, HEADINGS.fees), ...lines.map((line, index) => h("p", index === 0 ? { "data-testid": `move-pop-${name}-rates` } : {}, line)), ...(transfer ? [transfer] : []));
    }
  }

  /** The quote block, the button and the popovers' fee lines, from the fields and the cached quotes. */
  function paint(): void {
    const amount = amountState();
    const to = toState();
    const valid = amount.lamports !== undefined && to.valid;
    const key = amount.lamports !== undefined ? `${amount.lamports}:${to.b2 ? "b2" : "sol"}` : "";
    el("move-b2-note").hidden = !to.b2;
    group.hidden = to.b2;
    const activeLevel: Level = to.b2 ? "fast" : level;
    const quote = valid && quotesFor === key ? quotes.get(activeLevel) : undefined;
    quoteBlock.dataset["state"] = !valid ? "hidden" : quote ? "ready" : "loading";
    if (quote) {
      paintSol(el("move-quote-receiver"), lamportsOf(quote.receiver), false);
      el("move-quote-detail").textContent = quote.entryOnly ? FORM.quoteDirect(solFeeNumber(lamportsOf(quote.fees))) : FORM.quoteParts(quote.parts, solFeeNumber(lamportsOf(quote.fees)));
      paintSolFee(breakdownRows.b2, lamportsOf(quote.breakdown.b2));
      paintSolFee(breakdownRows.entry, lamportsOf(quote.breakdown.entrySpread));
      paintSolFee(breakdownRows.exit, lamportsOf(quote.breakdown.exitSpread));
      paintSolFee(breakdownRows.total, lamportsOf(quote.fees));
    }
    submit.disabled = loading || !quote;
    paintFees();
  }

  function onFields(): void {
    const amount = amountState();
    const to = toState();
    fieldMessage("amount", amount.message);
    fieldMessage("to", to.message);
    const key = amount.lamports !== undefined ? `${amount.lamports}:${to.b2 ? "b2" : "sol"}` : "";
    if (key && quotesFor !== key) {
      quotesFor = key;
      quotes = new Map();
      pending = new Set();
    }
    paint();
    window.clearTimeout(debounce);
    if (amount.lamports !== undefined && to.valid) debounce = window.setTimeout(() => void fetchQuotes(), 300);
  }

  async function fetchQuotes(): Promise<void> {
    if (!b2.moveQuote) return;
    window.clearTimeout(retry);
    const forKey = quotesFor;
    const to = toState();
    const asked = { amount: amountInput.value, destination: toInput.value };
    const needed: readonly Level[] = to.b2 ? ["fast"] : LEVELS;
    const missing = needed.filter((name) => !quotes.has(name) && !pending.has(name));
    if (missing.length === 0) return;
    for (const name of missing) pending.add(name);
    let failed = false;
    await Promise.all(
      missing.map(async (name) => {
        const result = await b2.moveQuote!({ ...asked, level: name });
        if (quotesFor !== forKey) return;
        pending.delete(name);
        if (result.ok) {
          quotes.set(name, result.value);
          return;
        }
        if (result.code === "ADDRESS_INVALID") {
          rejectedTo = asked.destination.trim();
          fieldMessage("to", result.message);
        } else if (result.code === "AMOUNT_INVALID") fieldMessage("amount", result.message);
        else failed = true;
      }),
    );
    if (quotesFor !== forKey) return;
    busy(failed);
    if (failed) {
      retry = window.setTimeout(() => void fetchQuotes(), RETRY_MS[Math.min(retries++, RETRY_MS.length - 1)]);
    } else retries = 0;
    paint();
  }

  async function loadRates(): Promise<void> {
    if (rates || !b2.moveRates) return;
    for (let attempt = 0; ; attempt++) {
      const result = await b2.moveRates();
      if (result.ok) {
        rates = result.value;
        // The market makers' published maximum replaces the build's until the next load.
        if (rates.maxLamports && limits) {
          limits = { min: limits.min, max: BigInt(rates.maxLamports) };
          fieldMessage("amount", amountState().message);
        }
        paintFees();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]));
    }
  }

  function setLoading(on: boolean): void {
    loading = on;
    submit.dataset["loading"] = String(on);
    submit.setAttribute("aria-busy", String(on));
    submit.querySelector("[data-sp-label]")!.textContent = on ? FORM.preparing : FORM.submit;
    paint();
  }

  amountInput.addEventListener("input", onFields);
  toInput.addEventListener("input", onFields);
  el("move-paste").addEventListener("click", async () => {
    const text = await navigator.clipboard.readText().catch(() => "");
    if (!text) return;
    toInput.value = text.trim();
    onFields();
  });

  // ---- deposit, code and progress -------------------------------------------------------------

  function paintDeposit(view: { depositAddress: string; amount: string; deadline: number; localnet?: boolean }): void {
    paintSol(el("move-deposit-amount"), lamportsOf(view.amount), false);
    placeTrack("deposit");
    progress.stage = "payment";
    track.set("payment", "waiting");
    el("move-deposit-address").textContent = view.depositAddress;
    el("move-deposit-qr").innerHTML = qrSvg(view.depositAddress);
    el("move-pay").hidden = view.localnet !== true;
    const tick = (): void => {
      const left = Math.max(0, view.deadline - Date.now());
      const s = Math.ceil(left / 1000);
      el("move-deposit-countdown").textContent = s <= 0 ? "Deposit window closed" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      if (s > 0) window.setTimeout(tick, 250);
    };
    tick();
  }

  // ---- the progress screen ------------------------------------------------------------------

  const track = createTrack();
  const BUSY_LINE = "B2 is busy right now. Your transfer is safe and continues automatically.";
  const TITLE = document.title || "B2";
  let progress: { stage: Station; plan: { amount: string; dueInMs: number; arrivedAt?: number }[]; nextInMs: number; arrived: number; parts: number; ended: boolean; busy: boolean; seen: Set<string> } = { stage: "payment", plan: [], nextInMs: 0, arrived: 0, parts: 0, ended: false, busy: false, seen: new Set() };
  let notifyWanted = false;

  function placeTrack(slot: "deposit" | "progress"): void {
    document.querySelector<HTMLElement>(`[data-mp-slot="${slot}"]`)!.append(track.root);
  }

  const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const about = (ms: number) => (ms < 60_000 ? `about ${Math.max(1, Math.round(ms / 1000))} s` : `about ${minutes(ms)}`);
  const short = (text: string) => (text.length > 12 ? `${text.slice(0, 4)}…${text.slice(-4)}` : text);

  function log(key: string, text: string, at = Date.now()): void {
    if (progress.seen.has(key)) return;
    progress.seen.add(key);
    const item = h("li", { "data-testid": "move-log-line" }, h("span", { class: "mp-log-time mono" }, clock(at)), h("span", {}, text));
    el("move-log").append(item);
  }

  function resetProgress(): void {
    progress = { stage: "payment", plan: [], nextInMs: 0, arrived: 0, parts: 0, ended: false, busy: false, seen: new Set() };
    el("move-log").replaceChildren();
    el("move-parts").replaceChildren();
    el("move-parts").hidden = true;
    el("move-done").hidden = true;
    el("move-returned").hidden = true;
    el("move-refund-prompt").hidden = true;
    el("move-part-refunded").hidden = true;
    el("move-new").hidden = true;
    el("move-how").hidden = true;
    document.title = TITLE;
  }

  function paintParts(): void {
    const row = el("move-parts");
    row.hidden = progress.plan.length === 0;
    if (progress.plan.length === 0) return;
    const total = progress.plan.reduce((sum, part) => sum + lamportsOf(part.amount), 0n) || 1n;
    const nextIndex = progress.plan.findIndex((part) => !part.arrivedAt);
    row.replaceChildren(
      ...progress.plan.map((part, index) => {
        const lamports = lamportsOf(part.amount);
        const state = part.arrivedAt ? "done" : index === nextIndex ? "next" : "later";
        const when = part.arrivedAt ? clock(part.arrivedAt) : index === nextIndex ? `in ${about(progress.nextInMs)}` : "";
        const bar = h("div", { class: "mp-part", "data-state": state, "data-testid": "move-part", style: `flex-grow: ${Number((lamports * 1000n) / total) || 1}` }, h("span", { class: "mp-part-fill" }), h("span", { class: "mp-part-amount" }, formatSol(lamports)), h("span", { class: "mp-part-when muted" }, when));
        bar.title = `${part.amount} SOL`;
        return bar;
      }),
    );
  }

  function status(text: string): void {
    el("move-step").textContent = text;
  }

  function paintStatus(): void {
    if (progress.ended) return;
    if (progress.busy) return status(BUSY_LINE);
    if (progress.stage === "payment") return status("Waiting for your payment");
    if (progress.stage === "private") return status("Making it private · about 30 s");
    if (progress.parts < 1) return status(preparing ? PREPARING : "Preparing delivery…");
    const current = Math.min(progress.arrived + 1, progress.parts);
    status(progress.arrived >= progress.parts ? "Finishing" : `Delivering · part ${current} of ${progress.parts} · next in ${about(progress.nextInMs)}`);
    document.title = `${progress.arrived}/${progress.parts} delivered · B2`;
  }

  function paintProgress(event: Record<string, unknown>, state?: MoveState): void {
    const phase = String(event["phase"] ?? state?.phase ?? "");
    if (phase === "preparing" || phase === "prepared") {
      preparing = phase === "preparing";
      paintStatus();
      return;
    }
    placeTrack("progress");
    const level = state?.level ?? started?.level;
    el("move-notice").hidden = level === "fast" || progress.ended;
    if (phase === "busy" || phase === "ok") {
      busy(phase === "busy");
      progress.busy = phase === "busy";
      track.set(progress.stage, progress.busy ? "busy" : "active");
      paintStatus();
      return;
    }
    const amount = state?.amount ?? started?.amount;
    const to = state?.destination ?? toInput.value.trim();
    if (amount) el("move-summary").textContent = `${formatSol(lamportsOf(amount))}${to ? ` → ${short(to)}` : ""}`;
    el("move-notify").hidden = typeof Notification === "undefined" || progress.ended || notifyWanted;
    // A resumed transfer: its stored plan and delivered parts first.
    if (state?.plan && progress.plan.length === 0) {
      progress.plan = state.plan.map((part) => ({ ...part }));
      progress.parts = state.plan.length;
      progress.arrived = state.plan.filter((part) => part.arrivedAt).length;
      progress.nextInMs = state.plan.find((part) => !part.arrivedAt)?.dueInMs ?? 0;
    } else if (state && progress.arrived === 0) {
      progress.arrived = state.arrived ?? 0;
      progress.parts = state.parts ?? 0;
    }
    if (phase === "deposit" && !state?.phase) {
      progress.stage = "payment";
      track.set("payment", "waiting");
    } else if (phase === "deposit-seen" || (phase === "deposit" && state)) {
      if (phase === "deposit-seen") {
        log("payment", "Payment received");
        progress.stage = "private";
        track.set("private", "active");
      } else {
        progress.stage = "payment";
        track.set("payment", "waiting");
      }
    } else if (phase === "private" || phase === "plan" || phase === "delivering" || phase === "eta" || phase === "part") {
      if (!progress.seen.has("payment")) log("payment", "Payment received");
      log("private", "Private");
      progress.stage = "delivery";
      if (phase === "plan") {
        progress.plan = ((event["plan"] as typeof progress.plan | undefined) ?? []).map((part) => ({ ...part }));
        progress.parts = progress.plan.length;
        progress.nextInMs = Number(event["nextInMs"] ?? 0);
      }
      if (phase === "eta") progress.nextInMs = Math.max(0, Number(event["remainingMs"] ?? progress.nextInMs));
      if (phase === "part") {
        progress.arrived = Number(event["part"] ?? progress.arrived);
        progress.parts = Math.max(progress.parts, Number(event["parts"] ?? 0));
        log(`part-${progress.arrived}`, `Part ${progress.arrived} of ${progress.parts} delivered · ${formatSol(lamportsOf(String(event["amount"] ?? "0")))}`);
      }
      track.set("delivery", "active");
      paintParts();
    } else if (phase === "done") {
      progress.ended = true;
      for (const part of progress.plan) part.arrivedAt ??= Date.now();
      progress.arrived = progress.parts;
      log("done", "Done");
      track.set("delivered", "done");
      paintParts();
      status("Delivered");
      document.title = "Delivered · B2";
      el("move-notice").hidden = true;
      el("move-done").hidden = false;
      el("move-new").hidden = false;
      el("move-how").hidden = false;
      el("move-notify").hidden = true;
      const delivered = lamportsOf(String(event["delivered"] ?? state?.delivered ?? "0"));
      const fees = lamportsOf(String(event["fees"] ?? state?.fees ?? "0"));
      paintSol(el("move-done-amount"), delivered);
      el("move-done-parts").textContent = String(event["parts"] ?? state?.parts ?? progress.parts);
      paintFeeRow(delivered + fees, fees);
      const ms = Number(event["durationMs"] ?? 0);
      el("move-done-time-row").hidden = !(ms > 0);
      el("move-done-time").textContent = ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)} h ${Math.round((ms % 3_600_000) / 60_000)} min` : ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`;
      if (notifyWanted && typeof Notification !== "undefined" && Notification.permission === "granted") new Notification("B2", { body: `Delivered ${formatSol(delivered)}.` });
      return;
    } else if (phase === "returned") {
      progress.ended = true;
      track.set("payment", "returned");
      status("Deposit returned to sender");
      document.title = TITLE;
      el("move-notice").hidden = true;
      el("move-refund-prompt").hidden = true;
      el("move-returned").hidden = false;
      el("move-new").hidden = false;
      el("move-how").hidden = false;
      el("move-notify").hidden = true;
      const reason = String(event["reason"] ?? state?.reason ?? "expired");
      el("move-returned-reason").textContent = reason === "wrong-amount" ? "Wrong amount: the payment was not the exact amount asked for." : "Expired: the payment did not arrive before the deadline.";
      return;
    } else if (phase === "refund-confirm") {
      show("move-progress");
      el("move-refund-prompt").hidden = false;
      el<HTMLInputElement>("move-refund-address").value = String(event["defaultAddress"] ?? "");
      status("Confirm refund address");
      return;
    } else if (phase === "part-retrying") {
      status(`Retrying delivery · attempt ${Number(event["attempt"] ?? 1) + 1}`);
      return;
    } else if (phase === "part-refunded") {
      progress.ended = true;
      el("move-part-refunded").hidden = false;
      el("move-new").hidden = false;
      el("move-how").hidden = false;
      el("move-notify").hidden = true;
      status("Refunded to your B2 balance");
      document.title = TITLE;
      return;
    }
    paintStatus();
  }

  /** Fees as an amount and the percentage actually paid; above the standard rate, the per-part minimum explains why. */
  function paintFeeRow(paid: bigint, fees: bigint): void {
    const node = el("move-done-fees");
    const pct = paid > 0n ? Number((fees * 1_000_000n) / paid) / 10_000 : 0;
    paintSolFee(node, fees, 4);
    node.textContent = `${node.textContent} · ${pct.toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
    const standard = rates ? Number(rates.total) : undefined;
    el("move-done-minimum").hidden = !(standard !== undefined && pct > standard + 0.005);
  }

  submit.addEventListener("click", async () => {
    if (!b2.moveStart || submit.disabled) return;
    setLoading(true);
    const result = await b2.moveStart({ amount: amountInput.value, destination: toInput.value, level });
    setLoading(false);
    if (!result.ok) {
      if (result.code === "MOVE_BUSY") busy(true);
      else if (result.code === "ADDRESS_INVALID") fieldMessage("to", result.message);
      else if (result.code === "AMOUNT_INVALID") fieldMessage("amount", result.message);
      else error(result.message);
      return;
    }
    busy(false);
    resetProgress();
    started = result.value;
    el("move-code").textContent = started.code;
    el<HTMLInputElement>("move-code-saved").checked = false;
    el<HTMLButtonElement>("move-code-continue").disabled = true;
    show("move-code");
  });

  el("move-code-saved").addEventListener("change", () => {
    el<HTMLButtonElement>("move-code-continue").disabled = !el<HTMLInputElement>("move-code-saved").checked;
  });
  el("move-code-copy").addEventListener("click", () => copy(el("move-code-copy"), el("move-code").textContent ?? "", 2000));
  el("move-code-download").addEventListener("click", () => {
    const code = el("move-code").textContent ?? "";
    if (!code) return;
    const url = URL.createObjectURL(new Blob([`${code}\nKeep this private. Anyone with it can redirect the transfer.\n`], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "b2-transfer-code.txt";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  el("move-code").addEventListener("focus", () => {
    const range = document.createRange();
    range.selectNodeContents(el("move-code"));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  el("move-code-continue").addEventListener("click", () => {
    if (!started) return;
    paintDeposit(started);
    void b2.moveState?.().then((result) => {
      if (result.ok && started) paintDeposit({ depositAddress: started.depositAddress, amount: started.amount, deadline: started.deadline, ...(result.value.localnet === true ? { localnet: true } : {}) });
    });
    show("move-deposit");
  });
  el("move-deposit-copy").addEventListener("click", () => copy(el("move-deposit-copy"), el("move-deposit-address").textContent ?? ""));
  el("move-pay").addEventListener("click", () => void b2.movePay?.());
  el("move-refund-confirm").addEventListener("click", async () => {
    if (!b2.moveConfirmRefund) return;
    const address = el<HTMLInputElement>("move-refund-address").value.trim();
    const result = await b2.moveConfirmRefund({ address });
    if (!result.ok) {
      error(result.message);
      return;
    }
    clearError();
    el("move-refund-prompt").hidden = true;
  });
  el("move-part-retry").addEventListener("click", async () => {
    el("move-part-refunded").hidden = true;
    progress.ended = false;
    if (!b2.moveResume) return;
    const result = await b2.moveResume();
    if (!result.ok) {
      error(result.message);
      return;
    }
    clearError();
    paintProgress({ phase: result.value.phase }, result.value);
  });

  el("move-open-wallet").addEventListener("click", async () => {
    if (openWallet) return openWallet();
    const status = (await (b2 as unknown as { syncStatus: () => Promise<Answer<{ wallet?: boolean }>> }).syncStatus()) as Answer<{ wallet?: boolean }>;
    show(status.ok && status.value.wallet ? "unlock" : "onboarding");
  });
  el("move-how").addEventListener("click", () => openHowItWorks?.());
  el("move-notify").addEventListener("click", async () => {
    if (typeof Notification === "undefined") return;
    const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    notifyWanted = permission === "granted";
    el("move-notify").hidden = notifyWanted;
  });
  el("move-new").addEventListener("click", () => {
    resetProgress();
    track.stop();
    started = undefined;
    amountInput.value = "";
    toInput.value = "";
    selectLevel(RECOMMENDED);
    onFields();
    show("send-privately");
  });
  el("move-resume-submit").addEventListener("click", async () => {
    const field = el<HTMLInputElement>("move-resume-code");
    const code = field.value;
    field.value = "";
    if (!b2.moveResume) return;
    const result = await b2.moveResume({ code });
    if (!result.ok) {
      error(result.message);
      return;
    }
    clearError();
    show("move-progress");
    paintProgress({ phase: result.value.phase }, result.value);
  });

  b2.onEvent((event) => {
    if (event["type"] !== "move") return;
    const phase = String(event["phase"] ?? "");
    if (phase === "deposit-seen" || phase === "private" || phase === "plan" || phase === "part" || phase === "eta" || phase === "done" || phase === "returned" || phase === "delivering" || phase === "refund-confirm" || phase === "part-retrying" || phase === "part-refunded") {
      if (el("screen-move-deposit").hidden === false || el("screen-move-progress").hidden === false || el("screen-move-code").hidden === false || phase === "refund-confirm" || phase === "part-refunded") show("move-progress");
      paintProgress(event);
    } else if (phase === "preparing" || phase === "prepared") paintProgress(event);
    else if (phase === "busy") busy(true);
    else if (phase === "ok") busy(false);
  });

  selectLevel(RECOMMENDED);
  el<HTMLButtonElement>("move-code-continue").disabled = true;
  el("move-pay").hidden = true;
  el("move-busy").hidden = true;
  el("move-notice").hidden = true;
  el("move-done").hidden = true;
  el("move-returned").hidden = true;
  el("move-refund-prompt").hidden = true;
  el("move-part-refunded").hidden = true;

  return {
    initLimits(moveLimits) {
      if (!moveLimits) return;
      limits = { min: BigInt(moveLimits.min), max: BigInt(moveLimits.max) };
      fieldMessage("amount", amountState().message);
    },
    fromStatus(state) {
      if (state.moveLimits) {
        limits = { min: BigInt(state.moveLimits.min), max: BigInt(state.moveLimits.max) };
        fieldMessage("amount", amountState().message);
      }
      const resume = location.pathname.replace(/\/+$/, "") === "/resume";
      if (resume) {
        show("move-resume");
        return true;
      }
      if (state.sendPrivately && state.move?.active) {
        show("move-progress");
        void b2.moveResume?.().then((result) => {
          if (result.ok) {
            if (result.value.depositAddress && result.value.phase === "deposit") {
              paintDeposit({ depositAddress: result.value.depositAddress, amount: result.value.amount ?? "", deadline: result.value.deadline ?? 0, ...(result.value.localnet === true ? { localnet: true } : {}) });
              show("move-deposit");
            }
            paintProgress({ phase: result.value.phase ?? "deposit" }, result.value);
          }
        });
        return true;
      }
      if (state.sendPrivately) {
        show("send-privately");
        void loadRates();
        return true;
      }
      return false;
    },
    open() {
      show("send-privately");
      void loadRates();
    },
    openTo(destination: string) {
      started = undefined;
      toInput.value = destination;
      show("send-privately");
      onFields();
      void loadRates();
    },
  };
}
