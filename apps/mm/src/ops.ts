// A market maker's operations beside its sessions: top-ups, the hot wallets'
// spread, rebalancing with the other market maker, and withdrawals. One action
// at a time (`run`); every amount that leaves is recorded before it is sent,
// so a restart may pay less within the pair, never twice.
//
// MM1 (entry) spends private balance and collects public SOL (its swept J
// balances); MM2 (exit) the opposite. MM2 drives rebalancing: when MM1's
// private balance or MM2's public balance is below 40% of its target, MM2
// sends private transfers to MM1's address, then MM1 pays the same value in
// public SOL to MM2's hot wallets, in uneven parts at random times within the
// window. The two talk over /internal/*, each request HMAC-signed with the
// shared MM_PEER_SECRET.

import { createHmac, randomInt } from "node:crypto";
import type { Address, TransactionSigner } from "@solana/kit";
import { DEFAULT_MAX_SHIELD_LAMPORTS, SOL, unshieldFee, type B2Wallet, type VaultConfig } from "b2-core";
import { SWEEP_FEE, type Chain } from "b2-settlement-client";
import type { Store } from "./store.ts";

/** Default per-shield cap when the chain's config account cannot be read. */
export const MAX_SHIELD_LAMPORTS = DEFAULT_MAX_SHIELD_LAMPORTS;
const MIN_ACTION = 10_000_000n;

export interface OpsConfig {
  readonly role: "entry" | "exit" | "both";
  readonly vault: VaultConfig;
  readonly feePayer: TransactionSigner;
  readonly hotWallets: readonly TransactionSigner[];
  readonly topUpWallet?: TransactionSigner;
  readonly topUpReserve?: bigint;
  readonly targetInventory?: bigint;
  readonly peerUrl?: string;
  readonly peerSecret?: string;
  /** Rebalance payments are spread over this window (ms); one hour by default. */
  readonly rebalanceWindowMs?: number;
  /** Least time between two top-up shields or spreads (ms). */
  readonly topUpSpacingMs?: number;
  /** MM1 merges its notes while idle (default true). */
  readonly mergeNotes?: boolean;
  /** How often MM2 checks the pair's balances (ms). */
  readonly rebalanceCheckMs?: number;
  readonly log?: (line: string) => void;
}

interface Pay {
  readonly to: Address;
  readonly amount: string;
  readonly at: number;
}

interface Rebalance {
  readonly id: string;
  readonly target: string;
  sent: string;
  state: "sending" | "sent" | "acked";
}

export interface PeerInventory {
  readonly private: string;
  readonly collected: string;
  readonly address: string;
}

const sum = (values: readonly bigint[]) => values.reduce((a, b) => a + b, 0n);
const min = (...values: bigint[]) => values.reduce((a, b) => (b < a ? b : a));
const max = (...values: bigint[]) => values.reduce((a, b) => (b > a ? b : a));

/** The largest payout one note of `amount` covers with its unshield fee. */
export function unshieldPayout(config: VaultConfig, amount: bigint): bigint {
  let payout = (amount * 10_000n) / 10_025n;
  while (payout > 0n && payout + unshieldFee(config, payout) > amount) payout--;
  while (payout + 1n + unshieldFee(config, payout + 1n) <= amount) payout++;
  return payout;
}

/** `amount` split into 2 to 4 parts of uneven size, each at least 1 lamport. */
export function unevenParts(amount: bigint): bigint[] {
  const count = amount < 4n ? Number(amount) : 2 + randomInt(3);
  const weights = Array.from({ length: count }, () => 1 + randomInt(1_000));
  const total = BigInt(weights.reduce((a, b) => a + b, 0));
  const parts = weights.map((weight) => max(1n, (amount * BigInt(weight)) / total));
  parts[parts.length - 1]! += amount - sum(parts);
  return parts.filter((part) => part > 0n);
}

export class Operations {
  readonly #config: OpsConfig;
  readonly #store: Store;
  readonly #chain: Chain;
  readonly #wallet: () => B2Wallet;
  readonly #paused: () => boolean;
  readonly #idle: () => boolean;
  readonly #changed: () => void;
  #queue: Promise<unknown> = Promise.resolve();
  #nextTopUp = 0;
  #nextCheck = 0;

  constructor(init: { config: OpsConfig; store: Store; chain: Chain; wallet: () => B2Wallet; paused: () => boolean; idle: () => boolean; changed: () => void }) {
    this.#config = init.config;
    this.#store = init.store;
    this.#chain = init.chain;
    this.#wallet = init.wallet;
    this.#paused = init.paused;
    this.#idle = init.idle;
    this.#changed = init.changed;
  }

  /** One operation at a time. */
  run<T>(action: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(action, action);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #serves(side: "entry" | "exit"): boolean {
    return this.#config.role === "both" || this.#config.role === side;
  }

  // ---- balances -----------------------------------------------------------------------------

  async privateBalance(): Promise<bigint> {
    await this.#wallet().syncAll();
    return (await this.#wallet().balances()).find((entry) => entry.asset === SOL)?.amount ?? 0n;
  }

  async hotBalance(): Promise<bigint> {
    return sum(await Promise.all(this.#config.hotWallets.map((wallet) => this.#chain.balance(wallet.address))));
  }

  /** MM1: its unspent private notes, largest first. */
  async notes(): Promise<bigint[]> {
    await this.#wallet().syncAll();
    return (await this.#wallet().vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).map((utxo) => utxo.amount).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  }

  async largestHot(): Promise<bigint> {
    const held = await Promise.all(this.#config.hotWallets.map((wallet) => this.#chain.balance(wallet.address)));
    return held.length === 0 ? 0n : max(...held);
  }

  #pays(): Pay[] {
    return this.#store.state<Pay[]>("pays", []);
  }

  /** MM1: public SOL its sweeps brought in and not yet paid to MM2, as far as the wallet holds it. */
  async collected(): Promise<bigint> {
    const wallet = this.#config.topUpWallet;
    if (!wallet) return 0n;
    const owed = sum(this.#pays().map((pay) => BigInt(pay.amount)));
    const held = (await this.#chain.balance(wallet.address)) - (this.#config.topUpReserve ?? 0n) - owed;
    return max(0n, min(BigInt(this.#store.state("collected", "0")), held));
  }

  /** Called after a sweep of J lands at `to`. */
  addCollected(to: Address, amount: bigint): void {
    if (to !== this.#config.topUpWallet?.address) return;
    this.#store.setState("collected", (BigInt(this.#store.state("collected", "0")) + amount).toString());
  }

  // ---- the watcher's round ------------------------------------------------------------------

  tick(): Promise<void> {
    return this.run(async () => {
      await this.#payDue();
      if (this.#paused()) return;
      if (Date.now() >= this.#nextTopUp) {
        const acted = (this.#serves("entry") && (await this.#topUp())) || (this.#serves("exit") && (await this.#spread()));
        if (acted) {
          const spacing = this.#config.topUpSpacingMs ?? 60_000;
          this.#nextTopUp = Date.now() + Math.floor(spacing * (0.5 + Math.random()));
          this.#changed();
        }
      }
      if (this.#serves("entry") && this.#config.mergeNotes !== false && this.#idle()) await this.#consolidate();
      if (this.#serves("exit") && this.#config.peerUrl && Date.now() >= this.#nextCheck) {
        this.#nextCheck = Date.now() + (this.#config.rebalanceCheckMs ?? 30_000);
        await this.#rebalance();
      }
    });
  }

  /** MM1: SOL above the reserve, its collected SOL and what it owes MM2 is shielded, one deposit at most at the cap. */
  async #topUp(): Promise<boolean> {
    const source = this.#config.topUpWallet;
    if (!source) return false;
    const balance = await this.#chain.balance(source.address);
    const owed = sum(this.#pays().map((pay) => BigInt(pay.amount)));
    const kept = (this.#config.topUpReserve ?? 50_000_000n) + BigInt(this.#store.state("collected", "0")) + owed + SWEEP_FEE;
    const excess = balance - kept;
    if (excess < MIN_ACTION) return false;
    const { maxShieldLamports } = await this.#chain.limits().catch(() => ({ maxShieldLamports: MAX_SHIELD_LAMPORTS }));
    const amount = min(excess, maxShieldLamports);
    const sent = await this.#wallet().shield({ from: source, asset: SOL, amount, sponsor: this.#config.feePayer });
    this.#config.log?.(`top-up: shielded ${amount} lamports in ${sent.signature}`);
    return true;
  }

  /** MM2: the hot wallet holding the most pays the one holding the least half the difference to the even share. */
  async #spread(): Promise<boolean> {
    const wallets = this.#config.hotWallets;
    if (wallets.length < 2) return false;
    const held = await Promise.all(wallets.map(async (wallet) => ({ wallet, balance: await this.#chain.balance(wallet.address) })));
    const even = sum(held.map((entry) => entry.balance)) / BigInt(wallets.length);
    const rich = held.reduce((a, b) => (b.balance > a.balance ? b : a));
    const poor = held.reduce((a, b) => (b.balance < a.balance ? b : a));
    const amount = min(rich.balance - even, even - poor.balance);
    if (amount < MIN_ACTION || amount * 10n < even) return false;
    await this.#chain.transfer(rich.wallet, poor.wallet.address, amount);
    return true;
  }

  /**
   * MM1, idle, one merge per round: while its two largest notes cover less than 40% of the private balance (a lock
   * spends at most two notes), those two become one; otherwise, above six notes, the two smallest become one.
   */
  async #consolidate(): Promise<void> {
    const wallet = this.#wallet();
    await wallet.syncAll();
    const notes = (await wallet.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).sort((a, b) => (a.amount > b.amount ? -1 : 1));
    if (notes.length < 3) return;
    const total = sum(notes.map((note) => note.amount));
    const inputs = (notes[0]!.amount + notes[1]!.amount) * 100n < total * 40n ? notes.slice(0, 2) : notes.length > 6 ? notes.slice(-2) : [];
    if (inputs.length < 2) return;
    await wallet.vaultTransfer(await wallet.address(), inputs[0]!.amount + inputs[1]!.amount, { inputs });
    await wallet.syncAll();
    this.#config.log?.("merged two private notes");
    this.#changed();
  }

  // ---- rebalancing --------------------------------------------------------------------------

  async #peer<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const raw = JSON.stringify(body);
    const mac = createHmac("sha256", this.#config.peerSecret!).update(raw).digest("hex");
    const response = await fetch(`${this.#config.peerUrl}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-mm-peer": mac }, body: raw });
    if (!response.ok) throw new Error(`peer ${path}: ${response.status}`);
    return (await response.json()) as T;
  }

  /** A call to the other market maker; undefined when none is configured. */
  async callPeer<T>(path: string, body: Record<string, unknown>): Promise<T | undefined> {
    if (!this.#config.peerUrl || !this.#config.peerSecret) return undefined;
    return this.#peer<T>(path, body);
  }

  /** MM1's answer to /internal/inventory. */
  async inventory(): Promise<PeerInventory> {
    return this.run(async () => ({ private: (await this.privateBalance()).toString(), collected: (await this.collected()).toString(), address: await this.#wallet().address() }));
  }

  /** MM2: rebalance when either side is under 40% of its target; finish one a restart interrupted first. */
  async #rebalance(): Promise<void> {
    let open = this.#store.state<Rebalance | null>("rebalance", null);
    if (open && open.state !== "acked") {
      // A restart during "sending" may have sent more than recorded; MM1 then pays less, which stays within the pair.
      await this.#notify(open);
      return;
    }
    const peer = await this.#peer<PeerInventory>("/internal/inventory", {});
    const mm1Private = BigInt(peer.private);
    const mm1Collected = BigInt(peer.collected);
    const mm2Public = await this.hotBalance();
    const mm2Private = await this.privateBalance();
    const target = this.#config.targetInventory ?? (mm1Private + mm1Collected + mm2Public + mm2Private) / 2n;
    if (target <= 0n || (mm1Private * 100n >= target * 40n && mm2Public * 100n >= target * 40n)) return;
    const amount = min(max(target - mm1Private, target - mm2Public), mm2Private, mm1Collected);
    if (amount < MIN_ACTION) return;
    open = { id: Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString("hex"), target: amount.toString(), sent: "0", state: "sending" };
    this.#store.setState("rebalance", open);
    const wallet = this.#wallet();
    let left = amount;
    while (left >= MIN_ACTION) {
      const notes = (await wallet.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).sort((a, b) => (a.amount > b.amount ? -1 : 1));
      const inputs = notes.slice(0, 2);
      if (inputs.length === 0) break;
      const value = min(left, sum(inputs.map((note) => note.amount)));
      await wallet.vaultTransfer(peer.address, value, { inputs: value <= inputs[0]!.amount ? [inputs[0]!] : inputs });
      left -= value;
      open.sent = (amount - left).toString();
      this.#store.setState("rebalance", open);
      await wallet.syncAll();
    }
    open.state = "sent";
    this.#store.setState("rebalance", open);
    this.#config.log?.(`rebalance ${open.id}: sent ${open.sent} lamports privately to MM1`);
    await this.#notify(open);
    this.#changed();
  }

  async #notify(open: Rebalance): Promise<void> {
    if (BigInt(open.sent) > 0n) await this.#peer("/internal/public-pay", { id: open.id, amount: open.sent, wallets: this.#config.hotWallets.map((wallet) => wallet.address) });
    open.state = "acked";
    this.#store.setState("rebalance", open);
  }

  /** MM1: owes `amount` in public SOL to MM2's hot wallets for rebalance `id`; recorded once. */
  async acceptPublicPay(body: Record<string, unknown>): Promise<{ ok: true }> {
    return this.run(async () => {
      const id = String(body["id"] ?? "");
      const amount = BigInt(String(body["amount"] ?? "0"));
      const wallets = Array.isArray(body["wallets"]) ? (body["wallets"] as unknown[]).map(String) : [];
      if (!/^[0-9a-f]{32}$/.test(id) || amount <= 0n || wallets.length === 0) throw new Error("bad public-pay");
      const seen = this.#store.state<string[]>("rebalances", []);
      if (seen.includes(id)) return { ok: true as const };
      const window = this.#config.rebalanceWindowMs ?? 3_600_000;
      const now = Date.now();
      const pays = this.#pays();
      for (const part of unevenParts(amount)) pays.push({ to: wallets[randomInt(wallets.length)]! as Address, amount: part.toString(), at: now + randomInt(Math.max(1, window)) });
      this.#store.setState("pays", pays);
      this.#store.setState("collected", max(0n, BigInt(this.#store.state("collected", "0")) - amount).toString());
      this.#store.setState("rebalances", [...seen, id].slice(-100));
      this.#config.log?.(`rebalance ${id}: owes ${amount} lamports in public SOL`);
      return { ok: true as const };
    });
  }

  /** MM1: the payments that are due, each removed from the record before it is sent. */
  async #payDue(): Promise<void> {
    const source = this.#config.topUpWallet;
    if (!source) return;
    for (const pay of this.#pays().filter((entry) => entry.at <= Date.now())) {
      if ((await this.#chain.balance(source.address)) < BigInt(pay.amount) + SWEEP_FEE) return;
      this.#store.setState("pays", this.#pays().filter((entry) => entry !== pay && !(entry.to === pay.to && entry.amount === pay.amount && entry.at === pay.at)));
      try {
        await this.#chain.transfer(source, pay.to, BigInt(pay.amount));
      } catch (error) {
        this.#store.setState("pays", [...this.#pays(), pay]);
        throw error;
      }
      this.#changed();
    }
  }

  // ---- withdrawal ---------------------------------------------------------------------------

  /**
   * Everything (`amount` undefined) or `amount` lamports to `to`: the private
   * balance unshielded note by note (each pays the B2 fee), then the public
   * wallets, the fee payer last. Returns what was sent.
   */
  withdraw(to: Address, amount: bigint | undefined, feeViewingPublicKey?: Uint8Array): Promise<{ from: string; amount: string; signature: string }[]> {
    return this.run(async () => {
      const sent: { from: string; amount: string; signature: string }[] = [];
      let left = amount;
      const done = () => left !== undefined && left <= 0n;
      const unshieldAll = async () => {
        const wallet = this.#wallet();
        await wallet.syncAll();
        const notes = (await wallet.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).sort((a, b) => (a.amount < b.amount ? -1 : 1));
        for (const note of notes) {
          if (done()) return;
          const most = unshieldPayout(this.#config.vault, note.amount);
          const payout = left === undefined ? most : min(most, left);
          if (payout <= 0n) continue;
          const result = await wallet.unshield({ to, asset: SOL, amount: payout, ...(feeViewingPublicKey ? { feeViewingPublicKey } : {}) });
          sent.push({ from: "private", amount: payout.toString(), signature: result.signature });
          if (left !== undefined) left -= payout;
        }
      };
      const fromPublic = async (wallet: TransactionSigner) => {
        if (done()) return;
        const balance = await this.#chain.balance(wallet.address);
        const most = balance - SWEEP_FEE;
        const value = left === undefined ? most : min(most, left);
        if (value <= 0n) return;
        const signature = await this.#chain.transfer(wallet, to, value);
        sent.push({ from: wallet.address, amount: value.toString(), signature });
        if (left !== undefined) left -= value;
      };
      if (this.#serves("entry")) await unshieldAll();
      for (const wallet of this.#config.hotWallets) await fromPublic(wallet);
      if (this.#config.topUpWallet) await fromPublic(this.#config.topUpWallet);
      if (this.#serves("exit")) await unshieldAll();
      if (left === undefined) {
        this.#store.setState("collected", "0");
        this.#store.setState("pays", []);
        await fromPublic(this.#config.feePayer);
      }
      this.#changed();
      return sent;
    });
  }
}
