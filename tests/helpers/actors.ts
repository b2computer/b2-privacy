import {
  generateKeyPairSigner,
  type Address,
  type TransactionPartialSigner,
} from "@solana/kit";
import { generateMnemonic } from "b2-core";

/**
 * Per-run test identities. Mnemonics live only in this object, in memory, for
 * the lifetime of the run; nothing here is printed or written to disk.
 */
export interface RunMnemonics {
  readonly alice: string;
  readonly bob: string;
  readonly carol: string;
  readonly dave: string;
  readonly erin: string;
  readonly frank: string;
}

export function freshMnemonics(): RunMnemonics {
  return Object.freeze({
    alice: generateMnemonic(),
    bob: generateMnemonic(),
    carol: generateMnemonic(),
    dave: generateMnemonic(),
    erin: generateMnemonic(),
    frank: generateMnemonic(),
  });
}

/** A fee sponsor that counts how many transactions it has signed. */
export interface CountingSigner {
  readonly signer: TransactionPartialSigner;
  readonly address: Address;
  signatures(): number;
}

export async function countingSigner(): Promise<CountingSigner> {
  const inner = await generateKeyPairSigner();
  let count = 0;
  const signer: TransactionPartialSigner = Object.freeze({
    address: inner.address,
    signTransactions: async (transactions, config) => {
      count += transactions.length;
      return inner.signTransactions(transactions, config);
    },
  });
  return Object.freeze({ signer, address: inner.address, signatures: () => count });
}
