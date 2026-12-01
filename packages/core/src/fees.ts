import { decodeTreeFees } from "@heliuslabs/spr/interface";
import {
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  createTransactionMessage,
  getBase64Decoder,
  getCompiledTransactionMessageEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type TransactionMessageBytesBase64,
} from "@solana/kit";
import type { B2Connection } from "./connection.js";
import { B2Error } from "./errors.js";

const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111" as Address;

/**
 * What one shield, send or unshield costs its fee payer, read from the chain
 * now: the network fee of a transaction with that payer as its one signer and
 * no priority fee (`getFeeForMessage`), as the vault's transactions are sent,
 * and the pool's fee, charged once per transaction that writes the tree (the
 * tree account's fee schedule).
 */
export async function readFees(conn: B2Connection, feePayer: Address): Promise<{ networkFee: bigint; poolFee: bigint }> {
  const rpc = conn.client.solanaRpc;
  const [tree, { value: lifetime }] = await Promise.all([rpc.getAccountInfo(conn.client.tree, { encoding: "base64", commitment: "confirmed" }).send(), rpc.getLatestBlockhash({ commitment: "confirmed" }).send()]);
  if (tree.value === null) throw new B2Error("MIRROR_MISMATCH", "sdk", "the tree account does not exist");
  const poolFee = decodeTreeFees(new Uint8Array(Buffer.from(tree.value.data[0], "base64"))).fees.feePerNullifier;
  const limit = new Uint8Array(5);
  limit[0] = 2;
  new DataView(limit.buffer).setUint32(1, 1_400_000, true);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (draft) => setTransactionMessageFeePayer(feePayer, draft),
    (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
    (draft) => appendTransactionMessageInstructions([{ programAddress: COMPUTE_BUDGET, data: limit }], draft),
  );
  const bytes = getBase64Decoder().decode(getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(message))) as TransactionMessageBytesBase64;
  const { value } = await rpc.getFeeForMessage(bytes, { commitment: "confirmed" }).send();
  if (value === null) throw new B2Error("BUILD_FAILED", "network", "the RPC did not price the fee (blockhash too old)");
  return { networkFee: BigInt(value), poolFee: BigInt(poolFee) };
}
