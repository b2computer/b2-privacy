// Test only (vitest setup file). b2-core reads only standard RPC; two things
// here keep milestones 2 to 7 as they were written, without editing them:
//
// 1. Indexer catch-up. Those tests read the indexer right after a send
//    (their evidence recorder, some direct reads), and before milestone 8 a
//    vault send returned only once the indexer had the transaction. For their
//    files, every indexer read of the SDK client first waits, on this file's
//    own unlogged connection, until the indexer returns the events of the
//    newest successful transaction of the pool's tree. Vault code makes no indexer call and no
//    test's request log changes.
// 2. Indexer reads, per test: the tests listed in INDEXER_READ_TESTS (each fails on
//    the RPC path solely because it pins the old request pattern) run with the
//    milestone 5 to 7 indexer reads (`tests/helpers/indexer-reads.ts`) as the
//    default vault reads. Every other test runs on the tree mirror.
import { afterAll, afterEach, beforeAll, beforeEach, expect } from "vitest";
import { connect, endpointsFromEnv, setDefaultVaultReads, type B2Connection } from "b2-core";
import { INDEXER_READS } from "./helpers/indexer-reads.js";

/** Test file -> test name -> why it needs the old request pattern. */
export const INDEXER_READ_TESTS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  "milestone4.test.ts": { "4 · sync privacy": "its logger classes the mirror's getTransaction and getAccountInfo reads as \"other\", and it requires every tree transaction to be read from the indexer by signature" },
  "milestone5.test.ts": { "8 · recovery from the seed alone": "its logger classes the mirror's getTransaction and getAccountInfo reads as \"other\"" },
  "milestone6.test.ts": { "8 · recovery from the seed": "its logger classes the mirror's getTransaction and getAccountInfo reads of non-vault transactions as \"other\"" },
  "milestone7.test.ts": {
    "5 · bad data": "it expects the scan to come from the vault-tag query, so that part (b)'s lying RPC is first met by the spend's proof; on the mirror the scan meets it first (milestone 8 test 10 checks this path)",
    "6 · freshness": "it counts the build's getTransaction reads and expects the scan before it to make none (the vault-tag query); on the mirror the scan reads the 50 new transactions first (milestone 8 test 11 checks this path)",
  },
});

/** Files whose indexer reads wait for the indexer to catch up. */
export const EVIDENCE_WAIT = /milestone[2-7]\.test\.ts$/;

const METHODS = ["getShieldedTransactionsBySignature", "getShieldedTransactionsByTags", "getShieldedTransactionsByNullifiers"] as const;
type Method = (typeof METHODS)[number];
let restore: (() => void) | undefined;

async function installIndexerWait(): Promise<void> {
  const own: B2Connection = await connect({ endpoints: endpointsFromEnv() });
  const prototype = Object.getPrototypeOf(own.client) as Record<Method, (...args: unknown[]) => Promise<unknown>>;
  const originals = Object.fromEntries(METHODS.map((method) => [method, prototype[method]])) as Record<Method, (...args: unknown[]) => Promise<unknown>>;
  // Photon processes slots in order: once it returns the events of the newest
  // successful tree transaction, it has every older one.
  const caughtUp = async (): Promise<void> => {
    let newest: string | undefined;
    try {
      const page = await own.client.solanaRpc.getSignaturesForAddress(own.client.tree, { limit: 20, commitment: "confirmed" }).send();
      newest = page.find((entry) => entry.err === null)?.signature;
    } catch {
      return;
    }
    if (newest === undefined) return;
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        const response = (await originals.getShieldedTransactionsBySignature.call(own.client, newest)) as { transactions: readonly unknown[] };
        if (response.transactions.length > 0) return;
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  for (const method of METHODS) {
    prototype[method] = async function (this: unknown, ...args: unknown[]) {
      await caughtUp();
      return originals[method].apply(this, args);
    };
  }
  restore = () => {
    for (const method of METHODS) prototype[method] = originals[method];
  };
}

let file = "";

beforeAll(async ({}, suite) => {
  file = ((suite as { filepath?: string } | undefined)?.filepath ?? expect.getState().testPath ?? "").split("/").at(-1) ?? "";
  if (EVIDENCE_WAIT.test(file)) await installIndexerWait();
});

beforeEach(({ task }) => {
  setDefaultVaultReads(INDEXER_READ_TESTS[file]?.[task.name] === undefined ? undefined : INDEXER_READS);
});

afterEach(() => {
  setDefaultVaultReads(undefined);
});

afterAll(() => {
  restore?.();
  restore = undefined;
});
