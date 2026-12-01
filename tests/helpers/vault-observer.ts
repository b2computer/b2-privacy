import { address, getBase58Decoder, getBase58Encoder, type Address, type Signature } from "@solana/kit";
import type { B2Connection } from "b2-core";

const SHIELDED_POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
/** The pool's UTXO root history is a ring of this many roots. */
const ROOT_HISTORY_CAPACITY = 100;
const base58 = getBase58Encoder();
const toBase58 = getBase58Decoder();

/** The vault instruction tags. */
const VAULT_KINDS: Readonly<Record<number, VaultTxKind>> = { 0: "deposit", 1: "release", 2: "transfer" };

export type VaultTxKind = "deposit" | "release" | "transfer";

interface TreeTx {
  readonly signature: Signature;
  readonly slot: number;
  readonly leaves: readonly number[];
  readonly vaultTaggedLeaves: readonly number[];
  readonly nullifiers: readonly string[];
  readonly signers: readonly string[];
  readonly feePayer: string;
  /** The vault instruction's kind, if the transaction calls the vault. */
  readonly vaultKind: VaultTxKind | undefined;
  /** Root indices from the last bytes of the proved instruction's data. */
  readonly utxoRootIndex: number | undefined;
}

export interface ObservedVaultUtxo {
  readonly signature: string;
  readonly slot: number;
  readonly leafIndex: number;
  readonly createdBy: VaultTxKind | "other";
  /** Signers other than the fee payer: a deposit's depositor; nobody for transfers and releases. */
  readonly creatorSigners: readonly string[];
  readonly landedBeforeSpend: boolean;
  readonly inSpendRoot: boolean;
  readonly createdBySpend: boolean;
  readonly status: "candidate" | "excluded";
  readonly reasons: readonly string[];
}

export interface SpendObservation {
  readonly spend: Readonly<{
    signature: string;
    slot: number;
    kind: VaultTxKind;
    nullifiers: readonly string[];
    utxoRootIndex: number;
    appendsBefore: number;
    rootAppendOrdinal: number;
    leavesInRoot: number;
  }>;
  readonly utxos: readonly ObservedVaultUtxo[];
  /** Vault UTXOs spent before this transaction landed: which ones is not public. */
  readonly earlierSpentInputs: number;
  readonly calibration: Readonly<{ provedTransactions: number; consistent: number }>;
  readonly facts: readonly string[];
  readonly inferences: readonly string[];
}

/** Tail of a proved instruction: tree-context count (1) then u16 utxo root index, u16 nullifier root index. */
function rootIndex(data: Uint8Array): number | undefined {
  if (data.length < 5) return undefined;
  const tail = data.subarray(data.length - 5);
  if (tail[0] !== 1) return undefined;
  return (tail[1] ?? 0) | ((tail[2] ?? 0) << 8);
}

async function treeHistory(conn: B2Connection, tree: Address, vaultProgramId: Address, vaultTag: string): Promise<TreeTx[]> {
  const rpc = conn.client.solanaRpc;
  const signatures: { signature: Signature; slot: number; failed: boolean }[] = [];
  let before: Signature | undefined;
  for (;;) {
    const page = await rpc.getSignaturesForAddress(tree, { limit: 1000, ...(before ? { before } : {}) }).send();
    signatures.push(...page.map((entry) => ({ signature: entry.signature, slot: Number(entry.slot), failed: entry.err !== null })));
    if (page.length < 1000) break;
    before = page.at(-1)!.signature;
  }
  const history: TreeTx[] = [];
  for (const { signature, slot, failed } of signatures) {
    if (failed) continue;
    const tx = await rpc
      .getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" })
      .send();
    if (!tx || tx.meta?.err) continue;
    const message = tx.transaction.message;
    const keys = message.accountKeys as readonly string[];
    const signerCount = message.header.numRequiredSignatures;
    let vaultKind: VaultTxKind | undefined;
    let utxoRootIndex: number | undefined;
    for (const instruction of message.instructions) {
      const program = keys[instruction.programIdIndex];
      const data = new Uint8Array(base58.encode(instruction.data));
      if (program === vaultProgramId) {
        vaultKind = VAULT_KINDS[data[0] ?? 255];
        utxoRootIndex = rootIndex(data);
      } else if (program === SHIELDED_POOL && utxoRootIndex === undefined) {
        utxoRootIndex = rootIndex(data);
      }
    }
    const shielded = await conn.client.getShieldedTransactionsBySignature(signature);
    const outputs = shielded.transactions.flatMap(({ transaction }) => transaction.outputSlots);
    const proofless = shielded.transactions.some(({ transaction }) => transaction.proofless);
    history.push({
      signature,
      slot,
      leaves: outputs.map((output) => Number(output.outputContext.leafIndex)),
      vaultTaggedLeaves: outputs.filter((output) => toBase58.decode(output.viewTag) === vaultTag).map((output) => Number(output.outputContext.leafIndex)),
      nullifiers: shielded.transactions.flatMap(({ transaction }) => transaction.nullifiers.map((value) => Buffer.from(value).toString("hex"))),
      signers: keys.slice(0, signerCount),
      feePayer: keys[0] ?? "?",
      vaultKind,
      utxoRootIndex: proofless ? undefined : utxoRootIndex,
    });
  }
  return history;
}

/**
 * Which vault UTXOs a vault transfer or release could be spending, from
 * public data only: the tree's history (RPC), Photon's parse of the same
 * instructions, and the root index each proved instruction carries in its
 * last bytes. Every output tagged with the vault PDA is a vault UTXO, whoever
 * created it: a deposit, a transfer, or a release's change.
 */
export async function observeVaultSpend(
  conn: B2Connection,
  input: Readonly<{ vaultProgramId: Address; vaultTag: string; signature: string }>,
): Promise<SpendObservation> {
  const history = await treeHistory(conn, address(conn.client.tree), input.vaultProgramId, input.vaultTag);
  // Appends are sequential, so leaf order is append order.
  const appends = history.filter((tx) => tx.leaves.length > 0).sort((a, b) => Math.min(...a.leaves) - Math.min(...b.leaves));
  const appendsBefore = (tx: TreeTx) => {
    const first = Math.min(...tx.leaves);
    return appends.filter((other) => Math.min(...other.leaves) < first).length;
  };

  const spend = history.find((tx) => tx.signature === input.signature);
  if (!spend || spend.utxoRootIndex === undefined || (spend.vaultKind !== "release" && spend.vaultKind !== "transfer")) {
    throw new Error("the spend is not a vault transfer or release in the tree history");
  }
  const before = appendsBefore(spend);

  // Calibration, on every other proved transaction: each names the root after
  // the last append before it, so a root index identifies a prefix of leaves.
  const proved = history.filter((tx) => tx.utxoRootIndex !== undefined && tx.leaves.length > 0 && tx !== spend);
  const inconsistent = proved.filter((tx) => tx.utxoRootIndex !== appendsBefore(tx) % ROOT_HISTORY_CAPACITY);
  const consistent = proved.length - inconsistent.length;
  let rootOrdinal = before;
  while (rootOrdinal > 0 && rootOrdinal % ROOT_HISTORY_CAPACITY !== spend.utxoRootIndex) rootOrdinal--;
  const leavesInRoot = appends.slice(0, rootOrdinal).reduce((count, tx) => count + tx.leaves.length, 0);
  const spendFirstLeaf = Math.min(...spend.leaves);

  const utxos: ObservedVaultUtxo[] = history
    .flatMap((tx) => tx.vaultTaggedLeaves.map((leafIndex) => ({ tx, leafIndex })))
    .map(({ tx, leafIndex }) => {
      const createdBySpend = tx === spend;
      const landedBeforeSpend = !createdBySpend && Math.min(...tx.leaves) < spendFirstLeaf;
      const inSpendRoot = leafIndex < leavesInRoot;
      const reasons: string[] = [];
      if (createdBySpend) reasons.push("an output of the spend itself");
      else if (!landedBeforeSpend) reasons.push("landed after the spend");
      else if (!inSpendRoot)
        reasons.push(`appended at leaf ${leafIndex}, after the root the spend proved against (root index ${spend.utxoRootIndex} covers leaves 0..${leavesInRoot - 1})`);
      return {
        signature: tx.signature,
        slot: tx.slot,
        leafIndex,
        createdBy: tx.vaultKind ?? ("other" as const),
        creatorSigners: tx.signers.filter((signer) => signer !== tx.feePayer),
        landedBeforeSpend,
        inSpendRoot,
        createdBySpend,
        status: landedBeforeSpend && inSpendRoot ? ("candidate" as const) : ("excluded" as const),
        reasons,
      };
    })
    .sort((a, b) => a.leafIndex - b.leafIndex);
  const earlierSpends = history.filter(
    (tx) => (tx.vaultKind === "release" || tx.vaultKind === "transfer") && tx !== spend && tx.leaves.length > 0 && Math.min(...tx.leaves) < spendFirstLeaf,
  );
  const earlierSpentInputs = earlierSpends.reduce((count, tx) => count + tx.nullifiers.length, 0);
  const candidates = utxos.filter((utxo) => utxo.status === "candidate");
  const byKind = (kind: string) => utxos.filter((utxo) => utxo.createdBy === kind).length;

  const facts = [
    `The ${spend.vaultKind} ${spend.signature.slice(0, 8)}… spends ${spend.nullifiers.length} vault UTXO(s), publishes ${spend.nullifiers.length} nullifier(s), and proves against UTXO root index ${spend.utxoRootIndex}.`,
    `${utxos.length} vault UTXOs exist in the tree history (created by ${byKind("deposit")} deposit outputs, ${byKind("transfer")} transfer outputs, ${byKind("release")} release change outputs); ${utxos.filter((utxo) => utxo.landedBeforeSpend).length} landed before the spend.`,
    `${earlierSpends.length} earlier vault transfers and releases spent ${earlierSpentInputs} vault UTXOs; their nullifiers do not reveal which ones.`,
    `Root-index calibration: ${consistent} of ${proved.length} other proved transactions name exactly the root after the appends before them (root index = appends so far mod ${ROOT_HISTORY_CAPACITY})` +
      (inconsistent.length > 0 ? `; exceptions: ${inconsistent.map((tx) => `${tx.signature.slice(0, 8)}… (root ${tx.utxoRootIndex}, ${appendsBefore(tx)} appends before)`).join(", ")}.` : "."),
    `The spend itself names root index ${spend.utxoRootIndex} while ${before} appends preceded it: its proof is ${before - rootOrdinal} append(s) older than the transaction.`,
    "Amounts, claims and owners' identities are encrypted; every vault UTXO names the same vault PDA as owner, and each carries its recipient's viewing public key in the clear (the confidential payload prefix).",
  ];
  const inferences = [
    `Candidates: ${candidates.length} vault UTXOs (${candidates.map((utxo) => `leaf ${utxo.leafIndex}`).join(", ") || "none"})` +
      (spend.nullifiers.length > 1 ? `, so ${(candidates.length * (candidates.length - 1)) / 2} unordered pairs for its ${spend.nullifiers.length} inputs.` : "."),
    ...utxos
      .filter((utxo) => utxo.status === "excluded")
      .map((utxo) => `Excluded leaf ${utxo.leafIndex} (${utxo.signature.slice(0, 8)}…, ${utxo.createdBy}): ${utxo.reasons.join("; ")}.`),
    `Without more information each candidate is equally likely, before discounting the ${earlierSpentInputs} already spent by earlier transfers and releases (which ones is not visible).`,
  ];
  return {
    spend: {
      signature: spend.signature,
      slot: spend.slot,
      kind: spend.vaultKind,
      nullifiers: spend.nullifiers,
      utxoRootIndex: spend.utxoRootIndex,
      appendsBefore: before,
      rootAppendOrdinal: rootOrdinal,
      leavesInRoot,
    },
    utxos,
    earlierSpentInputs,
    calibration: { provedTransactions: proved.length, consistent },
    facts,
    inferences,
  };
}
