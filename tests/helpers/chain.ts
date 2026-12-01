import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
  getSignatureFromTransaction,
  lamports,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signTransactionWithSigners,
  type Address,
  type Instruction,
  type Signature,
  type Transaction,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import { SOL_MINT } from "@heliuslabs/spr";
import { DepositAsset, depositInstruction } from "@heliuslabs/spr/interface";
import { B2Keys, type B2Connection } from "b2-core";

export interface Confirmed {
  readonly signature: Signature;
  readonly slot: bigint;
}

export async function airdrop(
  conn: B2Connection,
  to: Address,
  amount: bigint,
): Promise<Confirmed> {
  const signature = await conn.client.solanaRpc.requestAirdrop(to, lamports(amount)).send();
  const slot = await conn.client.confirmTransaction(signature);
  return { signature, slot };
}

export async function lamportBalance(conn: B2Connection, address: Address): Promise<bigint> {
  return conn.client.getBalance(address);
}

/** Upstream `sendAndConfirmFactory`: a version-1 message signed by its fee payer. */
export async function sendInstructions(
  conn: B2Connection,
  feePayer: TransactionSigner,
  instructions: readonly Instruction[],
): Promise<Confirmed> {
  const { value: lifetime } = await conn.client.solanaRpc.getLatestBlockhash().send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 1 }),
      (message) => setTransactionMessageFeePayerSigner(feePayer, message),
      (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
      (message) =>
        setTransactionMessageConfig(
          { computeUnitLimit: 450_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 },
          message,
        ),
      (message) => appendTransactionMessageInstructions(instructions, message),
    ),
  );
  assertIsTransactionWithBlockhashLifetime(signed);
  await sendTransactionWithoutConfirmingFactory({ rpc: conn.client.solanaRpc })(signed, {
    commitment: "confirmed",
  });
  const signature = getSignatureFromTransaction(signed);
  const slot = await conn.client.confirmTransaction(signature);
  return { signature, slot };
}

/** Upstream `sendTransactionFactory`: sign an SDK-compiled transaction and send it. */
export async function sendCompiled(
  conn: B2Connection,
  signers: readonly TransactionPartialSigner[],
  transaction: Transaction,
): Promise<Confirmed> {
  const signed = await signTransactionWithSigners(signers, transaction);
  assertIsTransactionWithBlockhashLifetime(signed);
  await sendTransactionWithoutConfirmingFactory({ rpc: conn.client.solanaRpc })(signed, {
    commitment: "confirmed",
  });
  const signature = getSignatureFromTransaction(signed);
  const slot = await conn.client.confirmTransaction(signature);
  return { signature, slot };
}

/**
 * Public on-ramp for the payer: the main wallet (i = 0) deposits its own SOL
 * into its own shielded balance and pays its own fee. A deposit reveals the
 * depositor, asset and amount by design; it is test funding, not part of
 * b2-core.
 */
export async function depositToMain(
  conn: B2Connection,
  mnemonic: string,
  amount: bigint,
): Promise<Confirmed> {
  const keys = await B2Keys.fromMnemonic(mnemonic);
  try {
    const main = keys.mainKeypair();
    const depositor = main.toSolanaSigner();
    const address = main.shieldedAddress();
    const instruction = await depositInstruction({
      tree: conn.client.tree,
      depositor,
      deposits: [
        {
          asset: DepositAsset.sol(),
          viewTag: address.confidentialViewTag(),
          recipientOwnerHash: address.ownerHash(),
          amount,
        },
      ],
    });
    const confirmed = await sendInstructions(conn, depositor, [instruction]);
    await conn.client.confirmPrivateTransaction(confirmed.signature);
    return confirmed;
  } finally {
    keys.destroy();
  }
}

export { SOL_MINT };
