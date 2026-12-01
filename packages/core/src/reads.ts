// Where vault scanning, history and recovery read shielded transactions. The
// default reads the tree mirror (standard RPC only); a connection may carry
// another source for tests that pin an earlier milestone's requests.
import type { IndexedShieldedTransaction } from "@heliuslabs/spr/transaction";
import type { Address, Signature } from "@solana/kit";
import type { B2Connection } from "./connection.js";
import type { TransactionCache } from "./txcache.js";
import type { VaultArtifacts } from "./vault/helper.js";

export interface ReadConfig {
  readonly programId: Address;
  readonly artifacts: VaultArtifacts;
  readonly transactionCache?: TransactionCache;
}

export interface VaultReads {
  /** Every transaction with the vault PDA's tag on an output or a message, in chain order. */
  vaultTransactions(conn: B2Connection, config: ReadConfig): Promise<readonly IndexedShieldedTransaction[]>;
  /** Every successful transaction of the pool's tree, in chain order. */
  treeTransactions(conn: B2Connection, config: ReadConfig): Promise<readonly IndexedShieldedTransaction[]>;
  /** The events of one transaction. */
  transaction(conn: B2Connection, config: ReadConfig, signature: Signature): Promise<readonly IndexedShieldedTransaction[]>;
}
