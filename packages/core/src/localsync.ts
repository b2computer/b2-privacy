// The SDK's wallet sync reads three indexer methods. This answers them from
// the tree mirror's transactions, already fetched with chain-wide reads, so a
// key's pool notes are found locally and no request names its tags or
// nullifiers.
import type { SyncClient } from "@heliuslabs/spr";
import type { IndexedShieldedTransaction } from "@heliuslabs/spr/transaction";
import { getBase58Encoder } from "@solana/kit";

type Request = Readonly<{ paginationToken?: string; limit?: number; filters?: { slot?: { gt?: bigint; gte?: bigint; lt?: bigint; lte?: bigint } } }>;

const PAGE_LIMIT = 1000;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const base58 = getBase58Encoder();

function inFilter(slot: bigint, filter: Request["filters"]): boolean {
  const range = filter?.slot;
  return (range?.gt === undefined || slot > range.gt) && (range?.gte === undefined || slot >= range.gte) && (range?.lt === undefined || slot < range.lt) && (range?.lte === undefined || slot <= range.lte);
}

/** Slot first, then raw signature bytes: the order the SDK checks pages in. */
function compare(a: { slot: bigint; signature: string }, b: { slot: bigint; signature: string }): number {
  if (a.slot !== b.slot) return a.slot < b.slot ? -1 : 1;
  const left = base58.encode(a.signature);
  const right = base58.encode(b.signature);
  for (let index = 0; index < 64; index++) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return 0;
}

const position = (item: { slot: bigint; signature: string }) => `1:${item.slot}:${item.signature}`;

/**
 * A `SyncClient` over `transactions` (every event of every successful tree
 * transaction, as the mirror rebuilt them), complete through `slot`.
 */
export function mirrorSyncClient(transactions: readonly IndexedShieldedTransaction[], slot: bigint, registry?: Pick<SyncClient, "solanaRpc" | "commitment">): SyncClient {
  const events = transactions.filter((tx) => tx.slot <= slot);
  // A page's snapshot slot must not be below the request's floor; the mirror
  // was read after any earlier answer that set it, so it is complete there too.
  const contextSlot = (request: Request) => {
    const range = request.filters?.slot;
    let floor = slot;
    if (range?.gt !== undefined && range.gt > floor) floor = range.gt;
    if (range?.gte !== undefined && range.gte - 1n > floor) floor = range.gte - 1n;
    return floor;
  };
  const page = <T extends { slot: bigint; signature: string }>(request: Request, rows: T[]) => {
    const limit = request.limit ?? PAGE_LIMIT;
    const after = request.paginationToken;
    const ordered = rows.filter((row) => inFilter(row.slot, request.filters)).sort(compare);
    const start = after === undefined ? 0 : ordered.findIndex((row) => position(row) === after) + 1;
    const data = ordered.slice(start, start + limit);
    const more = start + limit < ordered.length;
    return { context: { blockTime: 0n, slot: contextSlot(request) }, data, paginationToken: more ? position(data.at(-1)!) : null };
  };
  const grouped = (matches: IndexedShieldedTransaction[]) => {
    const bySignature = new Map<string, { slot: bigint; signature: string; events: IndexedShieldedTransaction[] }>();
    for (const tx of matches) {
      const entry = bySignature.get(tx.txSignature) ?? { slot: tx.slot, signature: tx.txSignature, events: [] };
      entry.events.push(tx);
      bySignature.set(tx.txSignature, entry);
    }
    return [...bySignature.values()];
  };
  const client = {
    ...registry,
    async getShieldedTransactionsByTags(request: Request & { tags: readonly Uint8Array[] }) {
      const tags = new Set(request.tags.map(hex));
      const matches = events.filter((tx) => tx.outputSlots.some((output) => tags.has(hex(output.viewTag))) || tx.messages.some((message) => tags.has(hex(message.viewTag))));
      return page(request, grouped(matches));
    },
    async getEncryptedUtxosByTags(request: Request & { tags: readonly Uint8Array[] }) {
      const tags = new Set(request.tags.map(hex));
      const bySignature = new Map<string, { slot: bigint; signature: string; outputs: unknown[] }>();
      for (const tx of events) {
        for (const output of tx.outputSlots) {
          if (!tags.has(hex(output.viewTag))) continue;
          const entry = bySignature.get(tx.txSignature) ?? { slot: tx.slot, signature: tx.txSignature, outputs: [] };
          entry.outputs.push({
            slot: tx.slot,
            txSignature: tx.txSignature,
            outputSlot: output,
            ...(tx.txViewingPublicKey === undefined ? {} : { txViewingPk: tx.txViewingPublicKey }),
            ...(tx.salt === undefined ? {} : { salt: tx.salt }),
          });
          bySignature.set(tx.txSignature, entry);
        }
      }
      return page(request, [...bySignature.values()]);
    },
    async getShieldedTransactionsByNullifiers(request: Request & { nullifiers: readonly Uint8Array[] }) {
      const wanted = new Set(request.nullifiers.map(hex));
      return page(request, grouped(events.filter((tx) => tx.nullifiers.some((nullifier) => wanted.has(hex(nullifier))))));
    },
  };
  return client as unknown as SyncClient;
}
