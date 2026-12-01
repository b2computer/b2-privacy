/**
 * The transfer's track: four stations (Payment, Private, Delivery,
 * Delivered), each a square tile of an ASCII halftone on a fixed monospace
 * grid with its own motif, joined by connectors. Only the active station and
 * the connector into it animate, at most 12 frames a second, and only while
 * the tab is visible; nothing animates with prefers-reduced-motion, at Done
 * or after a returned deposit.
 */

export type Station = "payment" | "private" | "delivery" | "delivered";
export type TrackMode = "waiting" | "active" | "busy" | "returned" | "done";

const STATIONS: readonly Station[] = ["payment", "private", "delivery", "delivered"];
const LABELS: Record<Station, string> = { payment: "Payment", private: "Private", delivery: "Delivery", delivered: "Delivered" };
const RAMP = " .:-=+*#%@";
const COLS = 15;
const ROWS = 8;
const FRAME_MS = 1000 / 12;

type Motif = (x: number, y: number, t: number) => number;

const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** x, y in [-1, 1] (y scaled for the 2:1 character cell); t in seconds; returns an intensity in [0, 1]. */
const MOTIFS: Record<Station | "return", Motif> = {
  // An arrow flowing in from the left.
  payment: (x, y, t) => {
    const shaft = Math.abs(y) < 0.18 && x < 0.35 ? 1 : 0;
    const head = x >= 0.2 && x < 0.8 && Math.abs(y) < (0.8 - x) * 1.1 ? 1 : 0;
    const mask = Math.max(shaft, head);
    return mask * (0.45 + 0.55 * (0.5 + 0.5 * Math.sin(x * 5 - t * 4)));
  },
  // A closed ring, its light running around it.
  private: (x, y, t) => {
    const d = Math.hypot(x, y);
    const ring = Math.exp(-((d - 0.62) ** 2) / 0.02);
    const angle = Math.atan2(y, x);
    return ring * (0.4 + 0.6 * (0.5 + 0.5 * Math.cos(angle - t * 2.5)));
  },
  // Several streams fanning out to the right.
  delivery: (x, y, t) => {
    let v = 0;
    for (const slope of [-0.75, 0, 0.75]) {
      const line = Math.exp(-((y - slope * (x + 0.9) * 0.55) ** 2) / 0.012);
      v = Math.max(v, (x > -0.95 ? line : 0) * (0.35 + 0.65 * (0.5 + 0.5 * Math.sin(x * 6 - t * 4 + slope))));
    }
    return v;
  },
  // A filled disc.
  delivered: (x, y) => (Math.hypot(x, y) < 0.7 ? 0.85 + 0.15 * (1 - Math.hypot(x, y)) : 0),
  // A returned deposit: an arrow pointing back out.
  return: (x, y, t) => {
    const shaft = Math.abs(y) < 0.18 && x > -0.35 ? 1 : 0;
    const head = x <= -0.2 && x > -0.8 && Math.abs(y) < (0.8 + x) * 1.1 ? 1 : 0;
    return Math.max(shaft, head) * (0.6 + 0.4 * (0.5 + 0.5 * Math.sin(-x * 5 - t * 2)));
  },
};

function render(motif: Motif, t: number): string {
  const lines: string[] = [];
  for (let row = 0; row < ROWS; row++) {
    let line = "";
    for (let col = 0; col < COLS; col++) {
      const x = (col / (COLS - 1)) * 2 - 1;
      const y = ((row / (ROWS - 1)) * 2 - 1) * 0.9;
      line += RAMP[Math.round(clamp(motif(x, y, t)) * (RAMP.length - 1))];
    }
    lines.push(line);
  }
  return lines.join("\n");
}

function connector(t: number, moving: boolean): string {
  if (!moving) return "··········";
  let out = "";
  for (let i = 0; i < 10; i++) out += (i - Math.floor(t * 8)) % 5 === 0 ? "•" : "·";
  return out;
}

export interface Track {
  readonly root: HTMLElement;
  set(stage: Station, mode: TrackMode): void;
  stop(): void;
}

export function createTrack(): Track {
  const reduced = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const root = document.createElement("div");
  root.className = "mp-track";
  root.dataset["testid"] = "move-track";
  const tiles = new Map<Station, { box: HTMLElement; art: HTMLElement; alt: HTMLElement }>();
  const conns = new Map<Station, HTMLElement>();
  for (const [index, station] of STATIONS.entries()) {
    if (index > 0) {
      const conn = document.createElement("div");
      conn.className = "mp-conn";
      conn.dataset["into"] = station;
      conn.setAttribute("aria-hidden", "true");
      conn.textContent = connector(0, false);
      root.append(conn);
      conns.set(station, conn);
    }
    const box = document.createElement("div");
    box.className = "mp-station";
    box.dataset["station"] = station;
    box.dataset["testid"] = `move-station-${station}`;
    box.dataset["state"] = "pending";
    const art = document.createElement("pre");
    art.className = "mp-tile";
    art.setAttribute("aria-hidden", "true");
    art.textContent = render(MOTIFS[station], 0);
    const label = document.createElement("span");
    label.className = "mp-label";
    label.textContent = LABELS[station];
    const alt = document.createElement("span");
    alt.className = "sr-only";
    alt.textContent = `${LABELS[station]}: not started`;
    box.append(art, label, alt);
    root.append(box);
    tiles.set(station, { box, art, alt });
  }

  let active: Station | undefined;
  let mode: TrackMode = "waiting";
  let raf = 0;
  let last = 0;
  let started = 0;

  const animating = () => active !== undefined && mode !== "done" && mode !== "returned" && !reduced() && document.visibilityState === "visible" && root.isConnected;

  const frame = (now: number) => {
    raf = 0;
    if (!animating()) return;
    if (now - last >= FRAME_MS * (mode === "busy" || mode === "waiting" ? 3 : 1)) {
      last = now;
      const t = (now - started) / 1000;
      const tile = tiles.get(active!)!;
      const motif = MOTIFS[active!];
      tile.art.textContent = mode === "waiting" ? render((x, y) => motif(x, y, 0) * (0.55 + 0.45 * Math.sin(t * 1.2)), t) : render(motif, t);
      const conn = conns.get(active!);
      if (conn) conn.textContent = connector(t, true);
    }
    raf = window.requestAnimationFrame(frame);
  };

  const kick = () => {
    if (raf === 0 && animating()) {
      started = started || performance.now();
      raf = window.requestAnimationFrame(frame);
    }
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") kick();
    else if (raf) {
      window.cancelAnimationFrame(raf);
      raf = 0;
    }
  });

  const track: Track = {
    root,
    set(stage, next) {
      const at = STATIONS.indexOf(stage);
      const previousActive = active;
      mode = next;
      for (const [index, station] of STATIONS.entries()) {
        const tile = tiles.get(station)!;
        let state: "pending" | "active" | "done";
        if (next === "returned") state = index === 0 ? "active" : "pending";
        else if (next === "done") state = "done";
        else state = index < at ? "done" : index === at ? "active" : "pending";
        const was = tile.box.dataset["state"];
        tile.box.dataset["state"] = state;
        if (next === "returned" && index === 0) tile.box.dataset["returned"] = "true";
        else delete tile.box.dataset["returned"];
        if (was === "active" && state === "done" && !reduced()) {
          tile.box.dataset["flash"] = "true";
          window.setTimeout(() => delete tile.box.dataset["flash"], 200);
        }
        tile.art.textContent = render(next === "returned" && index === 0 ? MOTIFS.return : MOTIFS[station], 0);
        tile.alt.textContent = `${LABELS[station]}: ${state === "done" ? "done" : state === "active" ? (next === "returned" ? "returned" : "in progress") : "not started"}`;
        const conn = conns.get(station);
        if (conn) {
          conn.dataset["state"] = state === "pending" ? "pending" : state === "done" ? "done" : "active";
          conn.textContent = connector(0, false);
        }
      }
      active = next === "done" || next === "returned" ? undefined : stage;
      if (active !== previousActive) started = performance.now();
      if (!active && raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      kick();
    },
    stop() {
      active = undefined;
      if (raf) window.cancelAnimationFrame(raf);
      raf = 0;
    },
  };
  return track;
}
