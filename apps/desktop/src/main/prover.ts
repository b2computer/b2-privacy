import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";

/** A port the OS has just handed out on 127.0.0.1 and released. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

export interface PoolProverPaths {
  readonly binary: string;
  readonly keysDir: string;
}

/** At most this many restarts within `RESTART_WINDOW_MS`; one more exit and the prover stays down. */
export const MAX_RESTARTS = 3;
export const RESTART_WINDOW_MS = 60_000;

export type ProverState = "up" | "restarting" | "unavailable";

/**
 * The pool's prover as a child process on 127.0.0.1 with a free port, with
 * key auto-download off and no indexer, so it proves from the data it is
 * sent and makes no request of its own. Started on demand and restarted when
 * it exits, at most `MAX_RESTARTS` times in `RESTART_WINDOW_MS`; after that it
 * stays down until `retry()`. Stopped on quit.
 */
export class PoolProver {
  readonly #paths: PoolProverPaths;
  #child: ChildProcess | undefined;
  #url: string | undefined;
  #starting: Promise<string> | undefined;
  /** Chosen once, so a restarted prover keeps its URL. */
  #ports: [number, number] | undefined;
  /** When each automatic restart began. */
  readonly #restarts: number[] = [];
  #stopped = false;
  #gaveUp = false;
  /** Operations in flight; a restart waits for them, so a proof whose prover died fails instead of being retried. */
  #held = 0;
  #restartDue = false;

  readonly #onRequest: (url: string) => void;
  readonly #onState: (state: ProverState) => void;

  constructor(paths: PoolProverPaths, onRequest: (url: string) => void = () => undefined, onState: (state: ProverState) => void = () => undefined) {
    this.#paths = paths;
    this.#onRequest = onRequest;
    this.#onState = onState;
  }

  #alive = false;
  #exits = 0;

  /** How many times a prover process has exited unasked. */
  get exits(): number {
    return this.#exits;
  }

  /** True once the restart limit was reached; only `retry()` starts it again. */
  get unavailable(): boolean {
    return this.#gaveUp;
  }

  /** Automatic restarts within the current window. */
  get restartsInWindow(): number {
    const now = Date.now();
    return this.#restarts.filter((at) => now - at < RESTART_WINDOW_MS).length;
  }

  /** Holds restarts while an operation is in flight. */
  hold(): void {
    this.#held++;
  }

  /** Ends a `hold()`; a restart that came due meanwhile happens now. */
  release(): void {
    this.#held = Math.max(0, this.#held - 1);
    if (this.#held === 0 && this.#restartDue) {
      this.#restartDue = false;
      void this.#exited();
    }
  }

  /** The user's retry: clears the restart count and starts the prover. */
  retry(): Promise<string> {
    this.#gaveUp = false;
    this.#restarts.length = 0;
    return this.url();
  }

  /** An exit that `stop()` did not ask for: restart, unless the limit is reached. */
  async #exited(): Promise<void> {
    if (this.#stopped || this.#gaveUp) return;
    await this.#starting?.catch(() => undefined);
    if (this.#stopped || this.#gaveUp || this.#alive) return;
    if (this.#held > 0) {
      this.#restartDue = true;
      return;
    }
    if (this.restartsInWindow >= MAX_RESTARTS) {
      this.#gaveUp = true;
      this.#onState("unavailable");
      return;
    }
    this.#restarts.push(Date.now());
    this.#onState("restarting");
    await this.url().then(
      () => this.#onState("up"),
      () => undefined,
    );
  }

  /** The running prover's process id; undefined once it exited or was killed by a signal. */
  get pid(): number | undefined {
    return this.#alive ? this.#child?.pid : undefined;
  }

  /** The prover's URL, starting it (again) if it is not running. */
  url(): Promise<string> {
    if (this.#alive && this.#url) return Promise.resolve(this.#url);
    if (this.#gaveUp) return Promise.reject(new Error("the pool prover stopped too often and was not restarted"));
    this.#stopped = false;
    this.#starting ??= this.#start().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #start(): Promise<string> {
    this.#ports ??= [await freePort(), await freePort()];
    const [port, metrics] = this.#ports;
    const env = { ...process.env };
    delete env["PROVER_INDEXER_URL"];
    delete env["PROVER_INDEXER_API_KEY"];
    const child = spawn(
      this.#paths.binary,
      ["start", "--keys-dir", this.#paths.keysDir, "--prover-address", `127.0.0.1:${port}`, "--metrics-address", `127.0.0.1:${metrics}`, "--auto-download=false"],
      { stdio: "ignore", env },
    );
    this.#child = child;
    this.#alive = true;
    child.on("exit", () => {
      if (this.#child !== child) return;
      this.#alive = false;
      if (!this.#stopped) this.#exits++;
      void this.#exited();
    });
    const url = `http://127.0.0.1:${port}`;
    for (let tries = 0; ; tries++) {
      if (!this.#alive) throw new Error("the pool prover exited");
      this.#onRequest(`${url}/health`);
      const ok = await fetch(`${url}/health`).then((response) => response.ok, () => false);
      if (ok) break;
      if (tries > 240) {
        child.kill();
        throw new Error("the pool prover did not start");
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    this.#url = url;
    return url;
  }

  stop(): void {
    this.#stopped = true;
    this.#alive = false;
    this.#child?.kill();
    this.#child = undefined;
    this.#url = undefined;
  }
}
