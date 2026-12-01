// Makes the one session waiting on its sweep (entry: J; exit: the recovery of
// J') due now, for a rollout's smoke test:
//
//   node … apps/mm/src/sweep-now.ts
//
// With the market maker's MM_DB and MM_DB_KEY, while it is stopped. Changes
// nothing when no session waits, and refuses when more than one does. Prints
// only counts.

import { Store } from "./store.ts";

const fail = (message: string): never => {
  process.stderr.write(`sweep-now: ${message}\n`);
  process.exit(1);
};
const env = (name: string): string => process.env[name]?.trim() || fail(`${name} is required`);
const keyHex = env("MM_DB_KEY");
if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) fail("MM_DB_KEY must be 64 hex characters");

interface Waiting {
  readonly id: string;
  readonly side: "entry" | "exit";
  readonly state: string;
  readonly quote: { readonly amount: string; readonly value: string };
  sweepAt?: number;
}

const DONE = ["swept", "refunded", "claimed", "recovered", "closed"];
const store = new Store(env("MM_DB"), Buffer.from(keyHex, "hex"));
const now = Date.now();
const waiting = store.open<Waiting>(DONE).filter((session) => session.sweepAt !== undefined && session.sweepAt > now);
if (waiting.length !== 1) {
  store.close();
  if (waiting.length === 0) {
    process.stdout.write("0 sessions wait on a sweep\n");
    process.exit(0);
  }
  fail(`${waiting.length} sessions wait on a sweep; at most one is allowed`);
}
const session = waiting[0]!;
session.sweepAt = now;
store.put(session.id, session.side, session.state, BigInt(session.side === "entry" ? session.quote.amount : session.quote.value), session);
store.close();
process.stdout.write(`1 ${session.side} session: its sweep is due now\n`);
