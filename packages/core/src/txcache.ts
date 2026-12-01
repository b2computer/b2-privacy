import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { B2Error } from "./errors.js";

export interface PersistedMirrorListingEntry {
  readonly signature: string;
  readonly ok: boolean;
  readonly slot: string;
}

/**
 * Replayed tree state and listing position persisted alongside a transaction
 * cache: public chain data only, checked against the tree account on every sync.
 */
export interface PersistedMirrorState {
  readonly version: 1;
  readonly tree: string;
  readonly poolProgram: string;
  readonly listing: readonly PersistedMirrorListingEntry[];
  readonly checkpoint: Uint8Array;
}

/**
 * Raw vault transactions as the RPC returned them: public chain data only,
 * keyed by signature, so history fetches each one once.
 */
export interface TransactionCache {
  get(signature: string): Promise<string | undefined>;
  put(signature: string, record: string): Promise<void>;
  /** Bulk write of `(signature, record)` pairs (snapshot import). */
  putMany?(entries: Iterable<readonly [string, string]>): Promise<void>;
  loadMirrorState?(): Promise<PersistedMirrorState | undefined>;
  saveMirrorState?(state: PersistedMirrorState | undefined): Promise<void>;
}

export class MemoryTransactionCache implements TransactionCache {
  readonly #records = new Map<string, string>();
  #mirror: PersistedMirrorState | undefined;

  async get(signature: string): Promise<string | undefined> {
    return this.#records.get(signature);
  }

  async put(signature: string, record: string): Promise<void> {
    this.#records.set(signature, record);
  }

  async putMany(entries: Iterable<readonly [string, string]>): Promise<void> {
    for (const [signature, record] of entries) this.#records.set(signature, record);
  }

  async loadMirrorState(): Promise<PersistedMirrorState | undefined> {
    return this.#mirror === undefined ? undefined : { ...this.#mirror, checkpoint: new Uint8Array(this.#mirror.checkpoint) };
  }

  async saveMirrorState(state: PersistedMirrorState | undefined): Promise<void> {
    this.#mirror = state === undefined ? undefined : { ...state, listing: [...state.listing], checkpoint: new Uint8Array(state.checkpoint) };
  }
}

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const ARCHIVE_FILE = "transactions.jsonl";
const CHECKPOINT_FILE = "mirror.checkpoint";
const LISTING_FILE = "mirror.listing.json";

async function writeAtomic(path: string, contents: Uint8Array | string): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, contents);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Public chain transactions and the mirror's checkpoint in `dir`. Single writes
 * use `${signature}.json` (and take precedence on read); bulk snapshot writes
 * append to `transactions.jsonl` so importing 40,000+ records writes one file.
 */
export class FileTransactionCache implements TransactionCache {
  readonly #dir: string;
  #archive: Map<string, string> | undefined;
  #loadingArchive: Promise<Map<string, string>> | undefined;

  constructor(dir: string) {
    this.#dir = dir;
  }

  #path(signature: string): string {
    if (!SIGNATURE.test(signature)) throw new B2Error("STATE_IDENTITY_MISMATCH", "state", "not a transaction signature", { details: { signature } });
    return join(this.#dir, `${signature}.json`);
  }

  async #ensureArchive(): Promise<Map<string, string>> {
    if (this.#archive) return this.#archive;
    this.#loadingArchive ??= (async () => {
      const map = new Map<string, string>();
      const text = await readFile(join(this.#dir, ARCHIVE_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (text) {
        for (const line of text.split("\n")) {
          if (!line) continue;
          const tab = line.indexOf("\t");
          if (tab > 0) map.set(line.slice(0, tab), line.slice(tab + 1));
        }
      }
      this.#archive = map;
      return map;
    })().finally(() => {
      this.#loadingArchive = undefined;
    });
    return this.#loadingArchive;
  }

  async get(signature: string): Promise<string | undefined> {
    const path = this.#path(signature);
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return (await this.#ensureArchive()).get(signature);
  }

  async put(signature: string, record: string): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    await writeFile(this.#path(signature), record);
  }

  async putMany(entries: Iterable<readonly [string, string]>): Promise<void> {
    await mkdir(this.#dir, { recursive: true });
    const archive = await this.#ensureArchive();
    const lines: string[] = [];
    for (const [signature, record] of entries) {
      if (!SIGNATURE.test(signature)) throw new B2Error("STATE_IDENTITY_MISMATCH", "state", "not a transaction signature", { details: { signature } });
      if (archive.get(signature) === record) continue;
      archive.set(signature, record);
      lines.push(`${signature}\t${record}\n`);
    }
    if (lines.length > 0) await appendFile(join(this.#dir, ARCHIVE_FILE), lines.join(""));
  }

  async loadMirrorState(): Promise<PersistedMirrorState | undefined> {
    try {
      const [metaText, checkpointBuf] = await Promise.all([
        readFile(join(this.#dir, LISTING_FILE), "utf8"),
        readFile(join(this.#dir, CHECKPOINT_FILE)),
      ]);
      const meta = JSON.parse(metaText) as { version?: unknown; tree?: unknown; poolProgram?: unknown; listing?: unknown };
      if (meta.version !== 1 || typeof meta.tree !== "string" || typeof meta.poolProgram !== "string" || !Array.isArray(meta.listing)) return undefined;
      return {
        version: 1,
        tree: meta.tree,
        poolProgram: meta.poolProgram,
        listing: meta.listing as PersistedMirrorListingEntry[],
        checkpoint: new Uint8Array(checkpointBuf),
      };
    } catch {
      return undefined;
    }
  }

  async saveMirrorState(state: PersistedMirrorState | undefined): Promise<void> {
    const cpPath = join(this.#dir, CHECKPOINT_FILE);
    const listPath = join(this.#dir, LISTING_FILE);
    if (state === undefined) {
      await Promise.all([rm(cpPath, { force: true }), rm(listPath, { force: true })]);
      return;
    }
    await mkdir(this.#dir, { recursive: true });
    await writeAtomic(cpPath, state.checkpoint);
    await writeAtomic(listPath, `${JSON.stringify({ version: 1, tree: state.tree, poolProgram: state.poolProgram, listing: state.listing })}\n`);
  }
}
