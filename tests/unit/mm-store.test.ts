import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { Store } from "../../apps/mm/src/store.ts";

describe("L1: market maker fee ledger encryption at rest", () => {
  it("migrates plaintext fee_ledger.opening rows on open and stores new rows encrypted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "b2-mm-store-"));
    try {
      const dbPath = join(dir, "sessions.db");
      const key = randomBytes(32);

      // Seed a pre-existing plaintext row as pre-L1 versions wrote it.
      const plainDb = new DatabaseSync(dbPath);
      plainDb.exec("CREATE TABLE fee_ledger (signature TEXT NOT NULL, utxo_hash TEXT PRIMARY KEY, opening TEXT NOT NULL, amount TEXT NOT NULL, created INTEGER NOT NULL)");
      plainDb
        .prepare("INSERT INTO fee_ledger (signature, utxo_hash, opening, amount, created) VALUES (?, ?, ?, ?, ?)")
        .run("sigPlain", "hash_plain", JSON.stringify({ secret: "plain-opening-bytes", slot: 10 }), "11476", Date.now());
      plainDb.close();

      // Opening Store migrates the plaintext row in place and seals new rows.
      const store = new Store(dbPath, key);
      store.putFee("sigNew", "hash_new", { secret: "new-opening-bytes", slot: 20 }, 38150n);
      expect(store.fees()).toEqual([
        { signature: "sigPlain", utxoHash: "hash_plain", opening: { secret: "plain-opening-bytes", slot: 10 }, amount: "11476" },
        { signature: "sigNew", utxoHash: "hash_new", opening: { secret: "new-opening-bytes", slot: 20 }, amount: "38150" },
      ]);
      store.close();

      // Raw SQLite file holds only ciphertext, never the opening JSON.
      const checkDb = new DatabaseSync(dbPath);
      const raw = checkDb.prepare("SELECT opening FROM fee_ledger ORDER BY created").all() as { opening: string }[];
      checkDb.close();
      expect(raw.length).toBe(2);
      for (const row of raw) {
        expect(row.opening.startsWith("enc1:")).toBe(true);
        expect(row.opening).not.toContain("opening-bytes");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
