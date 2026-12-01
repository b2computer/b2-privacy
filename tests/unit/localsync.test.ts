import { describe, expect, it } from "vitest";
import { B2Keys, generateMnemonic } from "b2-core";
import { ShieldedAccount } from "../../packages/core/src/account.js";
import { mirrorSyncClient } from "../../packages/core/src/localsync.js";

/** The parts of a key's saved wallet that a later indexer sync resumes from. */
function syncState(serialized: string): unknown {
  const snapshot = JSON.parse(serialized) as { lastSynced: unknown; syncCheckpoints: unknown };
  return { lastSynced: snapshot.lastSynced, syncCheckpoints: snapshot.syncCheckpoints };
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("milestone 11: a local scan leaves the key's indexer sync state as it was", () => {
  it("a key the indexer never read keeps no checkpoint", async () => {
    const keys = await B2Keys.fromMnemonic(generateMnemonic());
    const account = ShieldedAccount.create(1, keys.receiveKeypair(1));
    const before = syncState(account.serialize());
    await account.syncLocally(mirrorSyncClient([], 500n));
    expect(syncState(account.serialize())).toEqual(before);
    keys.destroy();
  });

  it("a key with indexer checkpoints keeps them unchanged", async () => {
    const keys = await B2Keys.fromMnemonic(generateMnemonic());
    const keypair = keys.receiveKeypair(2);
    const fresh = JSON.parse(ShieldedAccount.create(2, keypair).serialize()) as { syncCheckpoints: Record<string, { key: string; slot: string }[]> };
    const tag = hex(keypair.shieldedAddress().confidentialViewTag());
    fresh.syncCheckpoints = { transactions: [{ key: tag, slot: "40" }], proofless: [{ key: tag, slot: "41" }], nullifiers: [] };
    const account = ShieldedAccount.create(2, keypair, JSON.stringify(fresh));
    const before = syncState(account.serialize());
    await account.syncLocally(mirrorSyncClient([], 500n));
    expect(syncState(account.serialize())).toEqual(before);
    keys.destroy();
  });
});
