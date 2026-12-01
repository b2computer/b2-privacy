// A private deposit into a B2 wallet: the entry leg of a move ("Send
// privately"), whose claim pays the wallet's own address. Every share, code
// and session id derives from the wallet's deposit seed and the deposit's
// index, so a deposit resumes after a reload or on another device holding the
// same wallet, with no code: the entry market maker's /status gives its amount.

import type { Address } from "@solana/kit";
import { Chain, SLOT_MS, derive } from "./chain.ts";
import { Move, realClock, type EntryOwner, type MoveDeps, type StartedMove } from "./move.ts";
import { hex, type Status } from "./protocol.ts";

export interface DepositWallet extends EntryOwner {
  /** 32 bytes from the wallet's seed, kept for deposits only. */
  readonly seed: Uint8Array;
}

export interface StartDepositInput {
  readonly amount: bigint;
  readonly wallet: DepositWallet;
  readonly entryMm: string;
  /** The deposit's index: the first one this wallet has not used (see `nextDepositIndex`). */
  readonly index: number;
}

export type StartedDeposit = Omit<StartedMove, "code"> & { readonly index: number };

/** The deposit's move: entry only; its destination and exit are never used. */
function depositMove(input: { amount: bigint; wallet: DepositWallet; entryMm: string; index: number; startedAt: number }, deps: MoveDeps): Move {
  const seed = derive(input.wallet.seed, "deposit", input.index);
  return new Move({ seed, amount: input.amount, destination: "11111111111111111111111111111111" as Address, level: "fast", entryMm: input.entryMm, exitMm: input.entryMm, startedAt: input.startedAt }, deps, input.wallet);
}

/** The entry session id of deposit `index`: what the market maker knows it by. */
export function depositSessionId(wallet: Pick<DepositWallet, "seed">, index: number): string {
  return hex(derive(derive(wallet.seed, "deposit", index), "session-entry", 0));
}

/** Starts a deposit: the deposit address, the exact amount and the deadline; `run()` on the move finishes it. */
export async function startDeposit(input: StartDepositInput, deps: MoveDeps): Promise<StartedDeposit> {
  const move = depositMove({ ...input, startedAt: (deps.clock ?? realClock).now() }, deps);
  return { ...(await move.start()), move, index: input.index };
}

/** Deposit `index` from the market maker's record of it, or undefined when it never started there. */
export async function resumeDeposit(
  input: { wallet: DepositWallet; entryMm: string; index: number },
  deps: MoveDeps,
): Promise<{ move: Move; amount: bigint; state: string; address: string; deadline: number; claimSignature?: string } | undefined> {
  const fetcher = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const response = await fetcher(`${input.entryMm}/status?session=${depositSessionId(input.wallet, input.index)}`);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`market maker: ${response.status}`);
  const status = (await response.json()) as Status;
  const amount = BigInt(status.quote.amount);
  const clock = deps.clock ?? realClock;
  let deadline = 0;
  if (status.state === "locked" && status.quote.refundSlot) {
    const slots = BigInt(status.quote.refundSlot) - (await new Chain(deps.entryConn, deps.config).slot().catch(() => BigInt(status.quote.refundSlot)));
    deadline = clock.now() + Number(slots) * SLOT_MS;
  }
  return {
    move: depositMove({ ...input, amount, startedAt: clock.now() }, deps),
    amount,
    state: status.state,
    address: status.address ?? "",
    deadline,
    ...(status.claimSignature ? { claimSignature: status.claimSignature } : {}),
  };
}
