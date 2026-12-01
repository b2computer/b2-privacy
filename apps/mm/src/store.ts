// Sessions in SQLite, so a restarted service continues every move it holds.
// Each session is one JSON record (bigints as strings), sealed with
// AES-256-GCM under the service's key (the session id is the associated
// data): key shares, authorization codes and note openings never reach the
// file in plaintext. Beside it, in plaintext: the side, the state, the amount
// (for the in-flight cap) and when the record last changed (for retention).

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const IV = 12;
const TAG = 16;
const SEALED_PREFIX = "enc1:";

export class Store {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;

  constructor(path: string, key: Uint8Array) {
    if (key.length !== 32) throw new Error("the store key is 32 bytes");
    this.#key = Buffer.from(key);
    this.#db = new DatabaseSync(path);
    this.#db.exec("CREATE TABLE IF NOT EXISTS sealed_sessions (id TEXT PRIMARY KEY, side TEXT NOT NULL, state TEXT NOT NULL, lamports TEXT NOT NULL, updated INTEGER NOT NULL, data BLOB NOT NULL)");
    this.#db.exec("CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)");
    // Permanent fee ledger: never pruned by retention. Each row is one B2 fee note (signature, commitment, opening AES-GCM encrypted at rest).
    this.#db.exec(
      "CREATE TABLE IF NOT EXISTS fee_ledger (signature TEXT NOT NULL, utxo_hash TEXT PRIMARY KEY, opening TEXT NOT NULL, amount TEXT NOT NULL, created INTEGER NOT NULL)",
    );
    // Operations state (rebalances, scheduled payments, collected SOL): public amounts and addresses only.
    this.#db.exec("CREATE TABLE IF NOT EXISTS ops_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.#migrateFees();
  }

  /** Seals any pre-existing plaintext fee_ledger.opening rows under this store's key. */
  #migrateFees(): void {
    const plaintextRows = this.#db.prepare("SELECT utxo_hash, opening FROM fee_ledger WHERE opening NOT LIKE 'enc1:%'").all() as { utxo_hash: string; opening: string }[];
    if (plaintextRows.length === 0) return;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const update = this.#db.prepare("UPDATE fee_ledger SET opening = ? WHERE utxo_hash = ?");
      for (const row of plaintextRows) {
        const sealed = `${SEALED_PREFIX}${Buffer.from(this.#seal(`fee:${row.utxo_hash}`, JSON.parse(row.opening))).toString("base64")}`;
        update.run(sealed, row.utxo_hash);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  state<T>(name: string, fallback: T): T {
    const row = this.#db.prepare("SELECT value FROM ops_state WHERE name = ?").get(name) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as T) : fallback;
  }

  setState(name: string, value: unknown): void {
    this.#db.prepare("INSERT INTO ops_state (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(name, JSON.stringify(value));
  }

  #seal(id: string, value: unknown): Uint8Array {
    const iv = randomBytes(IV);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(id));
    const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]);
  }

  #open<T>(id: string, sealed: Uint8Array): T {
    const bytes = Buffer.from(sealed);
    const decipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, IV));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(bytes.subarray(bytes.length - TAG));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(IV, bytes.length - TAG)), decipher.final()]).toString("utf8")) as T;
  }

  get<T>(id: string): T | undefined {
    const row = this.#db.prepare("SELECT data FROM sealed_sessions WHERE id = ?").get(id) as { data: Uint8Array } | undefined;
    return row ? this.#open<T>(id, row.data) : undefined;
  }

  put(id: string, side: string, state: string, lamports: bigint, data: unknown): void {
    this.#db
      .prepare("INSERT INTO sealed_sessions (id, side, state, lamports, updated, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated = excluded.updated, data = excluded.data")
      .run(id, side, state, lamports.toString(), Date.now(), this.#seal(id, data));
  }

  /** Every session not in one of `done`. */
  /** Every session changed at or after `since` (ms). */
  updatedSince<T>(since: number): T[] {
    const rows = this.#db.prepare("SELECT id, data FROM sealed_sessions WHERE updated >= ?").all(since) as { id: string; data: Uint8Array }[];
    return rows.map((row) => this.#open<T>(row.id, row.data));
  }

  open<T>(done: readonly string[]): T[] {
    const rows = this.#db.prepare(`SELECT id, data FROM sealed_sessions WHERE state NOT IN (${done.map(() => "?").join(",")})`).all(...done) as { id: string; data: Uint8Array }[];
    return rows.map((row) => this.#open<T>(row.id, row.data));
  }

  /** The lamports of `side`'s sessions in none of the states `idle`. */
  inFlight(side: string, idle: readonly string[]): bigint {
    const rows = this.#db.prepare(`SELECT lamports FROM sealed_sessions WHERE side = ? AND state NOT IN (${idle.map(() => "?").join(",")})`).all(side, ...idle) as { lamports: string }[];
    return rows.reduce((sum, row) => sum + BigInt(row.lamports), 0n);
  }

  /** Deletes the sessions in one of `states` last changed before `before` (ms); returns how many. The fee ledger is never deleted. */
  prune(states: readonly string[], before: number): number {
    const result = this.#db.prepare(`DELETE FROM sealed_sessions WHERE state IN (${states.map(() => "?").join(",")}) AND updated < ?`).run(...states, before);
    return Number(result.changes);
  }

  /** Records a fee note's opening sealed to the treasury and encrypted at rest. Idempotent on the commitment. */
  putFee(signature: string, utxoHash: string, opening: unknown, amount: bigint): void {
    const sealed = `${SEALED_PREFIX}${Buffer.from(this.#seal(`fee:${utxoHash}`, opening)).toString("base64")}`;
    this.#db
      .prepare("INSERT INTO fee_ledger (signature, utxo_hash, opening, amount, created) VALUES (?, ?, ?, ?, ?) ON CONFLICT(utxo_hash) DO NOTHING")
      .run(signature, utxoHash, sealed, amount.toString(), Date.now());
  }

  /** Every fee opening (for GET /admin/fees and a treasury restore). */
  fees(): { signature: string; utxoHash: string; opening: unknown; amount: string }[] {
    const rows = this.#db.prepare("SELECT signature, utxo_hash, opening, amount FROM fee_ledger ORDER BY created").all() as {
      signature: string;
      utxo_hash: string;
      opening: string;
      amount: string;
    }[];
    return rows.map((row) => ({
      signature: row.signature,
      utxoHash: row.utxo_hash,
      opening: row.opening.startsWith(SEALED_PREFIX) ? this.#open(`fee:${row.utxo_hash}`, Buffer.from(row.opening.slice(SEALED_PREFIX.length), "base64")) : (JSON.parse(row.opening) as unknown),
      amount: row.amount,
    }));
  }

  hasFee(utxoHash: string): boolean {
    return this.#db.prepare("SELECT 1 FROM fee_ledger WHERE utxo_hash = ?").get(utxoHash) !== undefined;
  }

  /** The next value of a counter, starting at 0. */
  next(name: string): number {
    const row = this.#db.prepare("SELECT value FROM counters WHERE name = ?").get(name) as { value: number } | undefined;
    const value = row ? row.value + 1 : 0;
    this.#db.prepare("INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(name, value);
    return value;
  }

  close(): void {
    this.#db.close();
  }
}
