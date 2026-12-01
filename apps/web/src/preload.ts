import type { WebConfig } from "./config.js";
import type { Pin } from "./pins.js";

/**
 * What the page loads when. At start: only the app's code for the first
 * screen. When the user opens Create, Restore or Unlock: the engine, the files
 * it checks before it runs (the pool SDK's hasher, the vault helper), and the
 * release snapshot, downloaded and decoded while the user types.
 */
export const PRELOAD_SCREENS: ReadonlySet<string> = new Set(["create", "restore", "unlock"]);

/** Calls `start` once, the first time one of `PRELOAD_SCREENS` is shown. */
export class PreloadGate {
  readonly #start: () => void;
  #started = false;

  constructor(start: () => void) {
    this.#start = start;
  }

  shown(screen: string): void {
    if (this.#started || !PRELOAD_SCREENS.has(screen)) return;
    this.#started = true;
    this.#start();
  }
}

const pin = (file: { label: string; path: string; sha256: string; bytes: number }): Pin => ({ label: file.label, url: file.path, sha256: file.sha256, bytes: file.bytes });

/** The files the engine checks before it runs: the pool SDK's hasher and the vault helper. */
export function engineFiles(config: WebConfig, vaultWasm: Pin): Pin[] {
  return [vaultWasm, ...config.hasher.map(pin)];
}

/** The release snapshot's parts. */
export function snapshotFiles(config: WebConfig): Pin[] {
  return config.snapshot?.parts.map(pin) ?? [];
}
