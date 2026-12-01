// Test only: the vault reads of milestones 5 to 7, through the indexer (the
// vault-tag query, and every tree transaction by signature). The vitest
// setup file sets it for the earlier tests that need the old request
// pattern; b2-core itself reads the tree mirror over standard RPC. Each read
// first requires the indexer to have reached the RPC's confirmed slot, which
// the old send path guaranteed by waiting for the indexer after each send.
import { atSlot } from "@heliuslabs/spr/client";
import { bytes32 } from "@heliuslabs/spr/keypair";
import type { IndexedShieldedTransaction } from "@heliuslabs/spr/transaction";
import type { Signature } from "@solana/kit";
import { vaultAuthority, type B2Connection, type VaultReads } from "b2-core";

const PAGE = 1000;

const tip = async (conn: B2Connection) => atSlot(await conn.client.solanaRpc.getSlot({ commitment: "confirmed" }).send());

async function tagged(conn: B2Connection, tag: Uint8Array): Promise<IndexedShieldedTransaction[]> {
  const config = await tip(conn);
  const found: IndexedShieldedTransaction[] = [];
  let paginationToken: Parameters<typeof conn.client.getShieldedTransactionsByTags>[0]["paginationToken"];
  for (;;) {
    const page = await conn.client.getShieldedTransactionsByTags({ tags: [bytes32(tag)], limit: 100, ...(paginationToken === undefined ? {} : { paginationToken }) }, config);
    found.push(...page.data.flatMap((item) => item.events));
    if (page.paginationToken === null) return found;
    paginationToken = page.paginationToken;
  }
}

const trees = new WeakMap<B2Connection, Map<string, readonly IndexedShieldedTransaction[]>>();

export const INDEXER_READS: VaultReads = {
  async vaultTransactions(conn, config) {
    return tagged(conn, (await vaultAuthority(config.programId)).ownerTag());
  },
  async treeTransactions(conn) {
    let cache = trees.get(conn);
    if (!cache) trees.set(conn, (cache = new Map()));
    const rpc = conn.client.solanaRpc;
    const signatures: Signature[] = [];
    let before: Signature | undefined;
    for (;;) {
      const page = await rpc.getSignaturesForAddress(conn.client.tree, { limit: PAGE, ...(before ? { before } : {}) }).send();
      for (const entry of page) if (entry.err === null) signatures.push(entry.signature);
      if (page.length < PAGE) break;
      before = page.at(-1)!.signature;
    }
    const config = await tip(conn);
    const transactions: IndexedShieldedTransaction[] = [];
    for (const signature of signatures) {
      let events = cache.get(signature);
      if (!events) {
        const response = await conn.client.getShieldedTransactionsBySignature(signature, config);
        events = response.transactions.map(({ transaction }) => transaction);
        if (events.length > 0) cache.set(signature, events);
      }
      transactions.push(...events);
    }
    return transactions;
  },
  async transaction(conn, _config, signature) {
    return (await conn.client.getShieldedTransactionsBySignature(signature, await tip(conn))).transactions.map(({ transaction }) => transaction);
  },
};
