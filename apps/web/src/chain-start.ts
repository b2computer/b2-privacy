/**
 * The first sync in this browser: the release's tree snapshot is downloaded,
 * decoded and imported before the wallet syncs from it. `preload` starts the
 * download and decode early (the page calls it when Create, Restore or Unlock
 * opens); the first sync waits for it. If anything fails, the wallet does not
 * sync: a full replay from the chain's first transaction starts only when the
 * user chooses it (`chooseReplay`); until then every sync tries again.
 */
export interface ChainStartSteps<T> {
  /** Whether the snapshot still has to be imported in this browser. */
  needed(): Promise<boolean>;
  /** Downloads and decodes it; `onDecode` hears the download's end. */
  download(onProgress: (loaded: number, total: number) => void, onDecode: () => void): Promise<T>;
  /** Imports it and catches up to the tip; throws when it is refused or cannot be read. */
  importSnapshot(snapshot: T): Promise<void>;
  /** When no import is needed (the stored state is at or after the snapshot): brings that state forward. A failure leaves it to the sync. */
  skipped?(): Promise<void>;
  /** Hears each stage's share, 0 to 1. */
  progress(stage: "download" | "decode" | "import", fraction: number): void;
}

export class ChainStart<T = Uint8Array> {
  readonly #steps: ChainStartSteps<T>;
  #state: "unknown" | "ready" | "failed" | "replay" = "unknown";
  #prepared: Promise<T | undefined> | undefined;
  #running: Promise<void> | undefined;

  constructor(steps: ChainStartSteps<T>) {
    this.#steps = steps;
  }

  /** The wallet may sync: the snapshot is in (or was not needed), or the user chose a full replay. */
  get ready(): boolean {
    return this.#state === "ready" || this.#state === "replay";
  }

  get failed(): boolean {
    return this.#state === "failed";
  }

  /** Starts the download and decode, if the snapshot is still needed; a failure is reported by the next `ensure`. */
  preload(): void {
    if (this.ready) return;
    void this.#prepare().catch(() => undefined);
  }

  /** Brings the snapshot in; rejects with the error and leaves the wallet unsynced. A later call tries again. */
  ensure(): Promise<void> {
    if (this.ready) return Promise.resolve();
    this.#running ??= this.#run().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  /** Runs `syncAll` only once the wallet may sync; after a failed import it is not called. */
  async sync<R>(syncAll: () => Promise<R>): Promise<R> {
    await this.ensure();
    return syncAll();
  }

  /** The user's choice after a failed import: sync from the chain's first transaction. */
  chooseReplay(): void {
    this.#state = "replay";
    this.#prepared = undefined;
  }

  #prepare(): Promise<T | undefined> {
    this.#prepared ??= (async () => {
      if (!(await this.#steps.needed())) return undefined;
      return this.#steps.download(
        (loaded, total) => this.#steps.progress("download", total > 0 ? loaded / total : 0),
        () => this.#steps.progress("decode", 0),
      );
    })();
    this.#prepared.catch(() => {
      this.#prepared = undefined;
    });
    return this.#prepared;
  }

  async #run(): Promise<void> {
    try {
      const snapshot = await this.#prepare();
      if (snapshot === undefined) {
        await this.#steps.skipped?.().catch(() => undefined);
        this.#state = "ready";
        return;
      }
      this.#steps.progress("import", 0);
      await this.#steps.importSnapshot(snapshot);
      this.#prepared = undefined;
      this.#state = "ready";
    } catch (error) {
      this.#state = "failed";
      throw error;
    }
  }
}

/** Progress of a long step as a share and an estimate of the time left, from the rate so far. */
export class Meter {
  #started = 0;
  #at = 0;

  /** `fraction` done (0 to 1); `expectedSeconds` is the estimate before any progress. */
  eta(fraction: number, expectedSeconds?: number): number | null {
    const now = Date.now();
    if (this.#started === 0 || fraction < this.#at) this.#started = now;
    this.#at = fraction;
    if (fraction >= 1) return 0;
    if (fraction > 0.02) {
      const elapsed = (now - this.#started) / 1000;
      return Math.max(1, Math.round((elapsed / fraction) * (1 - fraction)));
    }
    return expectedSeconds === undefined ? null : Math.max(1, Math.round(expectedSeconds));
  }

  reset(): void {
    this.#started = 0;
    this.#at = 0;
  }
}
