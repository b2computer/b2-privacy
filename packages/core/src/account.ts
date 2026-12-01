import {
  LocalShieldedKeys,
  SOL_MINT,
  Wallet,
  deserializeWallet,
  serializeWallet,
  syncWallet,
  type ShieldedAddress,
  type SyncClient,
  type ShieldedKeypair,
  type WalletUtxo,
} from "@heliuslabs/spr";
import { AssetRegistry } from "@heliuslabs/spr/transaction";
import type { Address } from "@solana/kit";
import type { B2Connection } from "./connection.js";
import { B2Error } from "./errors.js";

/** One note the account can see, identified by its commitment. */
export interface OwnedOutput {
  readonly hash: string;
  readonly amount: bigint;
  readonly leafIndex: bigint;
  readonly spent: boolean;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** The shielded SOL balance of one derived key, backed by the SDK's `Wallet`. */
export class ShieldedAccount {
  readonly index: number;
  readonly address: ShieldedAddress;
  readonly solanaAddress: Address;
  readonly #keypair: ShieldedKeypair;
  readonly #wallet: Wallet;

  private constructor(index: number, keypair: ShieldedKeypair, wallet: Wallet) {
    this.index = index;
    this.#keypair = keypair;
    this.#wallet = wallet;
    this.address = keypair.shieldedAddress();
    this.solanaAddress = this.address.solanaAddress();
  }

  static create(index: number, keypair: ShieldedKeypair, serialized?: string): ShieldedAccount {
    const identity = keypair.shieldedAddress();
    if (serialized === undefined) {
      return new ShieldedAccount(index, keypair, new Wallet({ identity, registry: new AssetRegistry() }));
    }
    const wallet = deserializeWallet(serialized);
    if (!sameBytes(wallet.identity.toBytes(), identity.toBytes())) {
      throw new B2Error("STATE_IDENTITY_MISMATCH", "state", `stored state for index ${index} belongs to another key`);
    }
    return new ShieldedAccount(index, keypair, wallet);
  }

  /** Reads this key's notes from the indexer by its own tags only. */
  async sync(conn: B2Connection): Promise<void> {
    const keys = LocalShieldedKeys.fromKeypair(this.#keypair);
    try {
      await syncWallet({ wallet: this.#wallet, keys, client: conn.client });
    } finally {
      (keys as { destroy?: () => void }).destroy?.();
    }
  }

  /**
   * Reads this key's notes through `client` (the tree mirror's transactions)
   * instead of the indexer. The SDK's sync runs on a copy of this key's
   * wallet, and only its notes, nullifiers and history rows are taken back:
   * the indexer checkpoints and the last sync time stay as they were, so the
   * next indexer sync never asks for a slot the indexer has not reached.
   */
  async syncLocally(client: SyncClient): Promise<void> {
    const copy = deserializeWallet(serializeWallet(this.#wallet));
    const keys = LocalShieldedKeys.fromKeypair(this.#keypair);
    try {
      await syncWallet({ wallet: copy, keys, client });
    } finally {
      (keys as { destroy?: () => void }).destroy?.();
    }
    const state = copy._state();
    this.#wallet._replace({ utxos: state.utxos, transactions: state.transactions, nullifiers: state.nullifiers });
  }

  /** Every SOL note this key has seen, spent or not, including zero amounts. */
  outputs(): readonly OwnedOutput[] {
    return this.walletUtxos(true).map((entry) => ({
      hash: hex(entry.outputContext.hash),
      amount: entry.utxo.amount,
      leafIndex: entry.outputContext.leafIndex,
      spent: entry.spent,
    }));
  }

  unspent(): readonly OwnedOutput[] {
    return this.outputs().filter((output) => !output.spent);
  }

  balance(): bigint {
    return this.unspent().reduce((sum, output) => sum + output.amount, 0n);
  }

  /** @internal */
  walletUtxos(includeSpent = false): readonly WalletUtxo[] {
    return this.#wallet
      .utxos()
      .filter((entry) => entry.utxo.asset === SOL_MINT && entry.utxo.ringProgramId === undefined && (includeSpent || !entry.spent));
  }

  serialize(): string {
    return serializeWallet(this.#wallet);
  }
}
