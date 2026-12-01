import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getSignatureFromTransaction,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";
import { SOL_MINT, initializePoseidon } from "@heliuslabs/spr";
import { getAssociatedTokenAddress, getSplAssetRegistryAddress } from "@heliuslabs/spr/addresses";
import { getCreateAssociatedTokenAccountInstructionAsync } from "@heliuslabs/spr/instructions";
import { decodeTreeFees } from "@heliuslabs/spr/interface";
import { SppProofInputs, createExternalData, createProofOutput, decodeOutputData, type ProofOutputUtxo, type SettlementTransfer } from "@heliuslabs/spr/transaction";
import {
  AssetBook,
  B2Error,
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_ARTIFACTS,
  DEFAULT_VAULT_CONFIG,
  FileTransactionCache,
  MemoryStateStore,
  SOL,
  TOKEN_PROGRAM,
  VAULT_PROGRAM_ID,
  buildVaultStatement,
  callVaultHelper,
  checkMint,
  connect,
  createVaultScanCache,
  decodeVaultInstruction,
  decodeVaultPayee,
  endpointsFromEnv,
  prepareVaultShield,
  prepareVaultUnshield,
  scanVaultOutputs,
  sendPreparedVault,
  vaultAuthority,
  vaultClaim,
  vaultTaggedTransactions,
  type AssetInfo,
  type AssetName,
  type B2Connection,
  type FoundVaultUtxo,
  type HistoryEntry,
  type NetworkRequest,
  type VaultBuilt,
  type VaultStatement,
} from "b2-core";
import { loadKey, loadTokens, type TestTokens } from "../../scripts/localnet-tokens.js";
import { countingSigner, freshMnemonics, type CountingSigner } from "../helpers/actors.js";
import { airdrop } from "../helpers/chain.js";
import { EvidenceRecorder, rawBytes, type Evidence } from "../helpers/evidence.js";
import {
  ALPHA,
  addressCounts,
  containsMint,
  dataLengths,
  gateTx,
  gates,
  instructionView,
  lamportChanges,
  messageOrder,
  overlap,
  strippedLogs,
  type GateTx,
} from "../helpers/invisibility.js";
import { ROOT, RUN_EVIDENCE, runEvidenceDir } from "../helpers/paths.js";
import { programFailure, refusal, sanitize } from "../helpers/refusal.js";
import { isRegistryRead } from "../helpers/registry-read.js";
import { Blocked, Report, type SignatureRef } from "../helpers/report.js";
import { classifyRequests, encodings } from "../helpers/request-kinds.js";

const VAULT_DIR = join(ROOT, "programs", "vault");
const EVIDENCE_DIR = runEvidenceDir("6");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const TX_CACHE = join(ROOT, ".cache", "transactions");
const SHIELDED_POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
const RAW_ARTIFACTS = { ...DEFAULT_VAULT_ARTIFACTS, proverBin: join(VAULT_DIR, "target", "release", "vault-prover-raw") };
const CIRCUITS = ["deposit", "release", "transfer1", "transfer2", "shield", "unshield"] as const;

const LAMPORTS = 1_000_000_000n;
const base58 = { encode: (bytes: Uint8Array) => getBase58Decoder().decode(bytes), decode: (text: string) => new Uint8Array(getBase58Encoder().encode(text)) };
const addressBytes = (value: string) => new Uint8Array(getAddressEncoder().encode(value as Address));
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const json = (value: unknown) => `${JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry instanceof Uint8Array ? hex(entry) : entry), 2)}\n`;

type Label = "SOL" | "A" | "B";
const LABELS: readonly Label[] = ["SOL", "A", "B"];

interface CostRow {
  readonly asset: Label;
  readonly operation: string;
  readonly signature: string;
  readonly size_bytes: number;
  readonly compute_units: number | null;
  readonly program_proof_ms: number | null;
  readonly privacy_proof_ms: number | null;
  readonly sponsor_paid_lamports: number;
  readonly tx_fee_lamports: number;
  readonly rent_lamports: number;
  readonly pool_fee_lamports: number;
  readonly nullifiers: number;
}

const run = {
  conn: undefined as unknown as B2Connection,
  log: [] as NetworkRequest[],
  sponsor: undefined as unknown as CountingSigner,
  funder: undefined as unknown as CountingSigner,
  recorder: undefined as unknown as EvidenceRecorder,
  report: new Report({ evidenceLink: "evidence/m6", heading: "###" }),
  wallets: [] as B2Wallet[],
  tokens: undefined as unknown as TestTokens,
  holder: undefined as unknown as Awaited<ReturnType<typeof loadKey>>,
  vaultTag: "",
  costs: [] as CostRow[],
  deviations: [] as string[],
  notMeasured: [] as string[],
};

function assetOf(label: Label): AssetName {
  return label === "SOL" ? SOL : label === "A" ? run.tokens.mintA.address : run.tokens.mintB.address;
}

function sourceOf(label: Label) {
  return label === "SOL" ? run.funder.signer : run.holder;
}

async function open(mnemonic: string, options: Readonly<{ conn?: B2Connection; transactionCache?: FileTransactionCache }> = {}): Promise<B2Wallet> {
  const wallet = await B2Wallet.open({
    mnemonic,
    connection: options.conn ?? run.conn,
    sponsor: run.sponsor.signer,
    store: new MemoryStateStore(),
    vault: DEFAULT_VAULT_CONFIG,
    transactionCache: options.transactionCache ?? new FileTransactionCache(TX_CACHE),
  });
  run.wallets.push(wallet);
  return wallet;
}

async function held(wallet: B2Wallet, asset: AssetName): Promise<bigint> {
  return (await wallet.balances()).find((entry) => entry.asset === asset)?.amount ?? 0n;
}

async function capture(signature: Signature, test: string, label: string): Promise<Evidence> {
  return run.recorder.capture(signature, test, label);
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

function costRow(asset: Label, operation: string, entry: Evidence, built: VaultBuilt | undefined): CostRow {
  const payer = entry.accounts[0]!;
  const sponsorPaid = (payer.preLamports ?? 0) - (payer.postLamports ?? 0);
  // Rent: token accounts this transaction created (the sponsor pays for them); a SOL recipient's new balance is the payout.
  const tokenAccounts = new Set((entry.tokenBalances as { accountIndex: number }[]).map((balance) => balance.accountIndex));
  const rent = entry.accounts.filter((account, index) => tokenAccounts.has(index) && (account.preLamports ?? 0) === 0 && (account.postLamports ?? 0) > 0).reduce((sum, account) => sum + (account.postLamports ?? 0), 0);
  return {
    asset,
    operation,
    signature: entry.signature,
    size_bytes: entry.transactionSize,
    compute_units: entry.computeUnitsConsumed,
    program_proof_ms: built?.programProveMs ?? null,
    privacy_proof_ms: built?.sppProveMs ?? null,
    sponsor_paid_lamports: sponsorPaid,
    tx_fee_lamports: entry.fee,
    rent_lamports: rent,
    pool_fee_lamports: sponsorPaid - entry.fee - rent,
    nullifiers: entry.shielded.reduce((sum, event) => sum + event.nullifiers.length, 0),
  };
}

/** Signs with the sponsor and sends without preflight; waits for the status. */
async function sendUnchecked(instructions: readonly Instruction[]): Promise<{ signature: Signature; included: boolean; landed: boolean }> {
  const rpc = run.conn.client.solanaRpc;
  const { value: lifetime } = await rpc.getLatestBlockhash().send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 1 }),
      (draft) => setTransactionMessageFeePayerSigner(run.sponsor.signer, draft),
      (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
      (draft) => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 }, draft),
      (draft) => appendTransactionMessageInstructions([...instructions], draft),
    ),
  );
  assertIsTransactionWithBlockhashLifetime(signed);
  const signature = getSignatureFromTransaction(signed);
  await sendTransactionWithoutConfirmingFactory({ rpc })(signed as never, { commitment: "confirmed", skipPreflight: true });
  for (let attempt = 0; attempt < 120; attempt++) {
    const status = (await rpc.getSignatureStatuses([signature]).send()).value[0];
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return { signature, included: true, landed: status.err === null };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { signature, included: false, landed: false };
}

interface ChainOutcome {
  readonly status: "refused" | "landed" | "not run";
  readonly attempts: number;
  readonly signature?: string;
  readonly err?: unknown;
  readonly failure?: string;
  readonly logs?: readonly string[];
  readonly file?: string;
}

/** Sends a tampered transaction up to three times until a block includes it; its error and logs are kept. */
async function sendTampered(test: string, label: string, instructions: () => Promise<readonly Instruction[]>): Promise<ChainOutcome> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const sent = await sendUnchecked(await instructions());
    if (!sent.included) continue;
    const entry = await capture(sent.signature, test, label);
    const failed = entry.logs.find((line) => / failed: /.test(line));
    return {
      status: sent.landed ? "landed" : "refused",
      attempts: attempt,
      signature: sent.signature,
      err: entry.err,
      ...(failed ? { failure: sanitize(programFailure(failed, run.recorder.roles)) } : {}),
      logs: entry.logs.map(sanitize),
      file: entry.file,
    };
  }
  return { status: "not run", attempts: 3 };
}

function patched(data: Uint8Array, offset: number, bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(data);
  copy.set(bytes, offset);
  return copy;
}

function u64le(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

/** An output with the same owner, amount, blinding and data as `output`, in another asset: a well-formed commitment. */
function inAsset(output: ProofOutputUtxo, mint: Address, _assetId: bigint): ProofOutputUtxo {
  return createProofOutput({
    ...(output.ownerAddress ? { ownerAddress: output.ownerAddress } : {}),
    asset: mint,
    amount: output.amount,
    blinding: output.blinding,
    ...(output.ringProgramId ? { ringProgramId: output.ringProgramId } : {}),
    ...(output.ringDataHash ? { ringDataHash: output.ringDataHash } : {}),
    ...(output.dataHash ? { dataHash: output.dataHash } : {}),
    ...(output.ownerTag ? { ownerTag: output.ownerTag } : {}),
    data: output.data,
  });
}

/** Privacy-proof inputs with other outputs, inputs or public legs; the external data follows. */
function forgedSpp(spp: SppProofInputs, change: Readonly<{ outputs?: readonly ProofOutputUtxo[]; inputUtxos?: SppProofInputs["inputUtxos"]; legs?: readonly SettlementTransfer[] }>): SppProofInputs {
  const outputs = change.outputs ?? spp.outputs;
  const ext = spp.externalData;
  const externalData = createExternalData({
    instructionDiscriminator: ext.instructionDiscriminator,
    expiryUnixTs: ext.expiryUnixTs,
    interfaceTransfers: change.legs ?? ext.interfaceTransfers,
    ...(ext.dataHash ? { dataHash: ext.dataHash } : {}),
    ...(ext.ringDataHash ? { ringDataHash: ext.ringDataHash } : {}),
    txViewingPublicKey: ext.txViewingPublicKey,
    salt: ext.salt,
    outputs: ext.outputs.map((output, slot) => ({ ...output, utxoHash: outputs[slot]!.hash(spp.outputTreeId) })),
    resolvedOwnerTags: ext.resolvedOwnerTags,
    messages: ext.messages,
  });
  return new SppProofInputs({
    payer: spp.payer,
    inputUtxos: change.inputUtxos ?? spp.inputUtxos,
    outputs,
    externalData,
    blindingSeed: spp.blindingSeed,
    outputTreeId: spp.outputTreeId,
    cacheAccounts: spp.cacheAccounts,
  });
}

interface RawProve {
  readonly proved: boolean;
  readonly failure: string | null;
  readonly verifies: boolean | null;
}

async function rawPublicHash(fields: readonly Uint8Array[], privateTxHash: Uint8Array, transfers: readonly { mint: string; isDeposit: boolean; amount: bigint; account: string }[]): Promise<Uint8Array> {
  const response = (await callVaultHelper(RAW_ARTIFACTS, "rawPublicHash", {
    fields,
    privateTxHash,
    transfers: transfers.map((leg) => ({ mint: leg.mint === SOL_MINT ? new Uint8Array(32) : addressBytes(leg.mint), isDeposit: leg.isDeposit, amount: leg.amount, account: addressBytes(leg.account) })),
  })) as { publicHash: Uint8Array };
  return new Uint8Array(response.publicHash);
}

async function rawProve(circuit: string, proofInputs: Uint8Array, publicHash: Uint8Array): Promise<RawProve> {
  return (await callVaultHelper(RAW_ARTIFACTS, "rawProve", { circuit, proofInputs, publicHash })) as RawProve;
}

const PROVER_LOG = join(ROOT, ".localnet", "logs", "prover-server.log");

/**
 * Tries the privacy proof of forged inputs. The refusing component comes from the
 * prover server's own log lines written during the attempt: a constraint
 * the circuit's solver found unsatisfied, or a refusal before the circuit.
 */
async function trySpp(statement: VaultStatement, inputs: SppProofInputs): Promise<{ proved: boolean; refusedBy?: string; error?: string; proverLog?: readonly string[] }> {
  const from = (await stat(PROVER_LOG).catch(() => ({ size: 0 }))).size;
  try {
    await statement.proveSpp(inputs);
    return { proved: true };
  } catch (error) {
    const message = error instanceof B2Error ? error.message : String(error);
    const lines = (await readFile(PROVER_LOG).catch(() => Buffer.alloc(0))).subarray(from).toString("utf8").split("\n").filter((line) => / ERR /.test(line));
    const constraint = lines.find((line) => /constraint #\d+ is not satisfied/.test(line));
    return {
      proved: false,
      refusedBy: constraint ? "the privacy pool's circuit (a constraint the prover server's solver found unsatisfied)" : lines.length > 0 ? "the prover server, before the circuit" : "the SDK, before any request to the prover",
      error: sanitize(message).slice(0, 300),
      proverLog: lines.map((line) => line.slice(0, 200)),
    };
  }
}

describe("b2-core milestone 6 on localnet: tokens", () => {
  beforeAll(async () => {
    await rm(EVIDENCE_DIR, { recursive: true, force: true });
    await mkdir(EVIDENCE_DIR, { recursive: true });
    await initializePoseidon();
    run.conn = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => run.log.push(entry) });
    run.sponsor = await countingSigner();
    run.funder = await countingSigner();
    run.recorder = new EvidenceRecorder(run.conn, EVIDENCE_DIR);
    run.tokens = await loadTokens();
    run.holder = await loadKey("holder");
    run.vaultTag = (await vaultAuthority(VAULT_PROGRAM_ID)).pda;
    await capture((await airdrop(run.conn, run.sponsor.address, 400n * LAMPORTS)).signature, "0", "airdrop-sponsor");
    await capture((await airdrop(run.conn, run.funder.address, 300n * LAMPORTS)).signature, "0", "airdrop-funder");
    await capture((await airdrop(run.conn, run.holder.address, 50n * LAMPORTS)).signature, "0", "airdrop-holder");
    run.recorder.annotate(run.sponsor.address, "sponsor");
    run.recorder.annotate(run.funder.address, "SOL funder (public)");
    run.recorder.annotate(run.holder.address, "token holder (public)");
    run.recorder.annotate(VAULT_PROGRAM_ID, "vault program");
    run.recorder.annotate(run.vaultTag, "vault PDA");
    run.recorder.annotate(SHIELDED_POOL, "shielded pool");
    run.recorder.annotate(run.conn.client.tree, "pool tree account");
    run.recorder.annotate(run.tokens.mintA.address, "mint A");
    run.recorder.annotate(run.tokens.mintB.address, "mint B");
    run.recorder.annotate(run.tokens.token2022.address, "Token-2022 mint");

    const report = run.report;
    report.plan("1", "Regression", "Every milestone 1 to 5 test passes in this run, with their test files unchanged except the circuit count, the milestone 4 control fix and the registry-read rule. The six verifying-key hashes and the program build hash are recorded; a clean rebuild gives the same hash.");
    report.plan("2", "Round trip, SOL, A, B", "Per asset: alice shields S; sends a1 and a2 to bob; bob sends b to carol with a two-input transfer; carol unshields u to a new public account that has no account (SOL) or token account (A, B) before. Balances exactly alice S−a1−a2, bob a1+a2−b, carol b−u, recipient u, in base units.");
    report.plan("3", "Asset invisibility", "30 single-input transfers (10 SOL, 10 A, 10 B): (a) instruction view identical; (b) one ordering rule reproduces every message's account order; (c) data lengths, inner layout, number-free logs, signature count identical and 0 token-balance entries; (d) size, compute-unit and per-account lamport ranges overlap for all three asset pairs; (e) no mint bytes, 16-byte window or base58 in bytes or logs; (f) gate 1: 0 windows; gate 2: P(X ≥ k | n, p0) ≥ 0.001; (g) three controls, each reported by the real detector.");
    report.plan("4", "Asset binding", "Cases (a) spend A, outputs in B; (b) spend A, outputs in SOL; (c) inputs A and SOL; (d) release of A paying B; (e) release paying more than its input. Layer 1: with `vault-prover-raw`, both proofs of each false statement are attempted and what refuses is recorded; STOP if both proofs are made. Layer 2: an honest transaction of the kind, altered before sending; each is included in a block and fails. Wallet: (c) ASSET_MISMATCH, (e) INSUFFICIENT_FUNDS.");
    report.plan("5", "Payout tampering", "An unshield of A decoded with its real layout, then sent with: the recipient token account replaced by another of mint A; mint and SPL interface replaced by B's; the decoded amount changed. Each is included and fails. STOP if one lands.");
    report.plan("6", "Forged asset", "Two outputs to the recipient's one-time key with its claim: one whose payload names mint A while its commitment holds mint B; one with a wrong amount. Both land; the recipient's scan ignores both and every balance stays the same.");
    report.plan("7", "Token-2022", "A shield of a Token-2022 mint fails with TOKEN_PROGRAM_UNSUPPORTED before any transaction is simulated or sent.");
    report.plan("8", "Recovery", "Restored from the seed: balances per asset and history (direction, asset, amount) equal the test's record. Milestone 5 test 8's logger, plus the registry read and the raw read of vault-tagged transactions, classifies every request; none carries a wallet value. Negative control: single-asset registry lookups are classified other.");
    report.plan("9", "Small-order components", "Through the wallet's scan code, for both of two recipients whose scalars differ mod 8, the 8 small-order points T in (i) R+T, (ii) tx key+T with a ciphertext for those bytes, (iii) tx key+T with the honest ciphertext: identical accept pattern for both recipients; shared secret identical across the 8 points in (i) and (ii). Scan time on 1,000 outputs (100 the key's), before and after cofactor clearing, both measured.");
    report.plan("10", "Facade", "address, balances, history, shield, send, unshield for SOL and mint A; send to a Solana address fails with USE_UNSHIELD. After recovery, history has at least 10 entries covering shield, sent, received and unshield, equal to the test's record including the public counterparty of shields and unshields.");
    report.plan("11", "Costs (evidence)", "costs.json: per asset and operation, size, compute units, both proof times, and sponsor lamports split into transaction fee, pool fee (named from the tree account's fee schedule) and rent.");
    report.plan("12", "Mainnet facts (evidence)", "The recorded values from api.mainnet-beta.solana.com, unchanged.");
  }, 300_000);

  afterAll(async () => {
    for (const wallet of run.wallets) wallet.destroy();
    await run.recorder.writeLegend();
    await writeFile(join(EVIDENCE_DIR, "costs.json"), json({ units: "every field name carries its unit", rows: run.costs }));
    // Status is pass, fail or not run: a STOP is a fail; a row whose test never ran is not run.
    const rows = run.report.rows.map((row) => ({ ...row, status: row.status === "blocked" ? (/^not run/.test(row.actual) ? "not run" : "fail") : row.status }));
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const stop = rows.find((row) => /STOP/.test(row.actual));
    run.report.section("Deviations", run.deviations.length + run.notMeasured.length === 0 ? "none" : [...run.deviations, ...run.notMeasured.map((entry) => `Not measured: ${entry}`)].map((entry) => `- ${entry}`).join("\n"));
    const header = [
      "## Milestone 6 · tokens",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"])}; evidence ${statusOf(["11", "12"])}. ` + (stop ? `STOP condition hit in test ${stop.id}.` : "No STOP condition was hit."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only; mainnet facts are the recorded values. ${run.log.length} requests from the TypeScript client, ${run.log.filter((entry) => !entry.loopback).length} non-loopback. ` +
        `Evidence: ${run.recorder.entries.length} transaction files in [\`evidence/m6/\`](evidence/m6/) and the JSON files named in each row. Status is pass, fail or not run.`,
    ].join("\n");
    await run.report.write(SECTION_PATH, header);
    const statusById = new Map(rows.map((row) => [row.id, row.status]));
    const text = (await readFile(SECTION_PATH, "utf8"))
      .split("\n")
      .map((line) => {
        const match = /^\| (\w+) \| .*\| \*\*blocked\*\* \|/.exec(line);
        return match ? line.replace("| **blocked** |", `| **${statusById.get(match[1]!)}** |`) : line;
      })
      .join("\n");
    await writeFile(SECTION_PATH, text);
  });

  it("1 · regression: milestones 1 to 5 pass in this run", { timeout: 120_000 }, async () => {
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run through vitest's global setup");
      const results: string[] = [];
      for (const milestone of ["1", "2", "3", "4", "5"]) {
        const file = join(runEvidenceDir(milestone), "report-section.md");
        if ((await stat(file)).mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 6 in this run`);
        const statuses = [...(await readFile(file, "utf8")).matchAll(/^\| (\d+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) expect(entry.status, `milestone ${milestone} test ${entry.id}`).toBe("pass");
        results.push(`milestone ${milestone}: ${statuses.length}/${statuses.length} pass`);
      }
      const rust = join(VAULT_DIR, "target", "results", "vault-rust.json");
      if ((await stat(rust).then((entry) => entry.mtimeMs, () => 0)) < started) throw new Error("milestone 2's Rust end-to-end test did not pass in this run");
      const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
      const keys = Object.fromEntries(await Promise.all(CIRCUITS.map(async (circuit) => [circuit, await sha(join(VAULT_DIR, "target", "zk", "vault-program", circuit, "vk.bin"))] as const)));
      const build = (JSON.parse(await readFile(join(runEvidenceDir("3"), "build.json"), "utf8")) as { build: { first: { sha256: string }; second: { sha256: string }; identical: boolean } }).build;
      await writeFile(join(EVIDENCE_DIR, "build.json"), json({ verifyingKeys: keys, program: build }));
      expect(build.identical, "a clean rebuild gives the same program hash").toBe(true);
      return {
        actual: `${results.join("; ")}; milestone 2 Rust end-to-end: pass. Verifying keys (sha256 of vk.bin): ${CIRCUITS.map((circuit) => `${circuit} \`${keys[circuit]!.slice(0, 16)}…\``).join(", ")}. Program \`vault_program.so\` sha256 \`${build.first.sha256}\`; a clean rebuild in a fresh target directory: \`${build.second.sha256}\` (identical). Full hashes in [\`build.json\`](evidence/m6/build.json).`,
        signatures: [],
        leakage: "As recorded in milestones 1 to 5.",
      };
    });
  });

  it("2 · round trip in SOL, mint A and mint B", { timeout: 2_400_000 }, async () => {
    await run.report.run("2", async () => {
      const m = freshMnemonics();
      const [alice, bob, carol] = [await open(m.alice), await open(m.bob), await open(m.carol)];
      const [bobAddress, carolAddress] = [await bob.address(), await carol.address()];
      const amounts: Record<Label, { S: bigint; a1: bigint; a2: bigint; b: bigint; u: bigint }> = {
        SOL: { S: 200_000_000n, a1: 30_000_000n, a2: 20_000_000n, b: 40_000_000n, u: 25_000_000n },
        A: { S: 1_000_000n, a1: 150_000n, a2: 100_000n, b: 200_000n, u: 125_000n },
        B: { S: 2_000_000_000n, a1: 300_000_000n, a2: 200_000_000n, b: 400_000_000n, u: 250_000_000n },
      };
      const signatures: SignatureRef[] = [];
      const lines: string[] = [];
      for (const label of LABELS) {
        const asset = assetOf(label);
        const { S, a1, a2, b, u } = amounts[label];
        const shield = await alice.shield({ from: sourceOf(label), asset, amount: S });
        const shieldEntry = await capture(shield.signature, "2", `${label}-alice-shields`);
        run.costs.push(costRow(label, "shield", shieldEntry, shield.built));
        const t1 = await alice.send({ to: bobAddress, asset, amount: a1 });
        const t1Entry = await capture(t1.signature, "2", `${label}-alice-sends-bob-1`);
        run.costs.push(costRow(label, "transfer, 1 input", t1Entry, t1.built));
        const t2 = await alice.send({ to: bobAddress, asset, amount: a2 });
        const t2Entry = await capture(t2.signature, "2", `${label}-alice-sends-bob-2`);
        run.costs.push(costRow(label, "transfer, 1 input", t2Entry, t2.built));
        const merge = await bob.send({ to: carolAddress, asset, amount: b });
        expect(merge.inputs.length, `${label}: bob's transfer spends two inputs`).toBe(2);
        const mergeEntry = await capture(merge.signature, "2", `${label}-bob-sends-carol-two-inputs`);
        run.costs.push(costRow(label, "transfer, 2 inputs", mergeEntry, merge.built));

        const recipient = await generateKeyPairSigner();
        run.recorder.annotate(recipient.address, `${label} unshield recipient (public)`);
        const account = label === "SOL" ? recipient.address : await getAssociatedTokenAddress(recipient.address, asset as Address, TOKEN_PROGRAM);
        const before = (await run.conn.client.solanaRpc.getAccountInfo(account, { encoding: "base64" }).send()).value;
        expect(before, `${label}: the recipient has no ${label === "SOL" ? "account" : "token account"} before the unshield`).toBeNull();
        const unshield = await carol.unshield({ to: recipient.address, asset, amount: u });
        const unshieldEntry = await capture(unshield.signature, "2", `${label}-carol-unshields`);
        run.costs.push(costRow(label, "unshield", unshieldEntry, unshield.built));
        const after = (await run.conn.client.solanaRpc.getAccountInfo(account, { encoding: "base64" }).send()).value;
        const recipientHolds = label === "SOL" ? BigInt(after?.lamports ?? 0n) : Buffer.from(after!.data[0], "base64").readBigUInt64LE(64);
        expect(recipientHolds, `${label}: the recipient holds exactly u`).toBe(u);

        const [aliceHas, bobHas, carolHas] = [await held(alice, asset), await held(bob, asset), await held(carol, asset)];
        expect(aliceHas, `${label}: alice`).toBe(S - a1 - a2);
        expect(bobHas, `${label}: bob`).toBe(a1 + a2 - b);
        expect(carolHas, `${label}: carol`).toBe(b - u);
        lines.push(`${label}: S=${S}, a1=${a1}, a2=${a2}, b=${b}, u=${u}; alice ${aliceHas} (=${S - a1 - a2}), bob ${bobHas} (=${a1 + a2 - b}), carol ${carolHas} (=${b - u}), recipient ${recipientHolds} (=${u}); no ${label === "SOL" ? "account" : "token account"} before the unshield`);
        signatures.push(...[shieldEntry, t1Entry, t2Entry, mergeEntry, unshieldEntry].map(ref));
      }
      return {
        actual: `Every balance equals its precomputed value, in base units. ${lines.join(". ")}.`,
        signatures: signatures.filter((entry) => /unshield|two-inputs/.test(entry.label)),
        leakage: "A shield shows its source account, mint and amount; an unshield its mint, amount and recipient. The three private transfers per asset show neither.",
      };
    });
  });

  it("3 · asset invisibility on 30 single-input transfers", { timeout: 2_400_000 }, async () => {
    await run.report.run("3", async () => {
      const m = freshMnemonics();
      const [alice, bob] = [await open(m.alice), await open(m.bob)];
      const bobAddress = await bob.address();
      const units: Record<Label, bigint> = { SOL: 1_000_000n, A: 10_000n, B: 1_000_000n };
      const byAsset: Record<Label, Evidence[]> = { SOL: [], A: [], B: [] };
      for (const label of LABELS) {
        const asset = assetOf(label);
        await capture((await alice.shield({ from: sourceOf(label), asset, amount: units[label] * 20n })).signature, "3", `${label}-fund`);
        for (let index = 0; index < 10; index++) {
          const sent = await alice.send({ to: bobAddress, asset, amount: units[label] });
          expect(sent.inputs.length, `${label} transfer ${index} spends one input`).toBe(1);
          const entry = await capture(sent.signature, "3", `${label}-transfer-${index}`);
          byAsset[label].push(entry);
          run.costs.push(costRow(label, "transfer, 1 input", entry, sent.built));
        }
      }
      const all = LABELS.flatMap((label) => byAsset[label].map((entry) => ({ label, entry })));
      const counts = addressCounts(all.map(({ entry }) => entry));
      const views = all.map(({ label, entry }) => ({ label, entry, view: instructionView(entry, counts) }));
      const mints = [run.tokens.mintA.address, run.tokens.mintB.address];

      // (a) instruction view
      const distinctViews = new Set(views.map(({ view }) => view.lines.join("\n")));
      // (b) message view
      const orders = views.map(({ entry }) => messageOrder(entry));
      const unordered = orders.filter((order) => !order.matches);
      if (unordered.length > 0) throw new Blocked(`STOP (3b): the ordering rule does not reproduce ${unordered.length} of 30 account lists; first observed ${unordered[0]!.observed.join(",")} vs ${unordered[0]!.recomputed.join(",")}`);
      // (c) other identical properties
      const distinct = (values: readonly string[]) => new Set(values).size;
      const lengthsDistinct = distinct(views.map(({ entry }) => dataLengths(entry).join(" ")));
      const logsDistinct = distinct(views.map(({ entry }) => strippedLogs(entry).join("\n")));
      const signaturesDistinct = distinct(views.map(({ entry }) => String(entry.signatures.length)));
      const tokenEntries = views.reduce((sum, { entry }) => sum + entry.tokenBalances.length, 0);
      // (d) ranges
      const ranges: Record<string, Record<Label, number[]>> = { size: { SOL: [], A: [], B: [] }, computeUnits: { SOL: [], A: [], B: [] } };
      const perAccount: Record<Label, number[][]> = { SOL: [], A: [], B: [] };
      for (const { label, entry, view } of views) {
        ranges["size"]![label].push(entry.transactionSize);
        ranges["computeUnits"]![label].push(entry.computeUnitsConsumed ?? 0);
        perAccount[label].push(lamportChanges(entry, view.order));
      }
      const pairs: [Label, Label][] = [["SOL", "A"], ["SOL", "B"], ["A", "B"]];
      const width = Math.max(...LABELS.flatMap((label) => perAccount[label].map((row) => row.length)));
      const rangeFailures: string[] = [];
      for (const [name, values] of Object.entries(ranges)) for (const [x, y] of pairs) if (!overlap(values[x], values[y])) rangeFailures.push(`${name} ${x}/${y}`);
      for (let position = 0; position < width; position++) {
        const column = (label: Label) => perAccount[label].map((row) => row[position] ?? 0);
        for (const [x, y] of pairs) if (!overlap(column(x), column(y))) rangeFailures.push(`lamports of account ${position} ${x}/${y}`);
      }
      // (e) mint bytes
      const detect = (entry: Evidence, bytes: Uint8Array = rawBytes(entry)) => mints.filter((mint) => containsMint(bytes, mint) || containsMint(entry.logs.join("\n"), mint));
      const mintHits = views.flatMap(({ entry }) => detect(entry).map((mint) => `${entry.label}: ${mint}`));
      // (f) gates
      const population: GateTx[] = views.map(({ label, entry }) => gateTx(entry, label));
      const real = gates(population);

      // (g) controls, through the same detectors
      const aEntries = byAsset.A;
      const plantAt = (entry: Evidence) => {
        const bytes = rawBytes(entry);
        const data = base58.decode(entry.instructions.find((instruction) => instruction.programId === VAULT_PROGRAM_ID)!.dataBase58);
        return Buffer.from(bytes).indexOf(Buffer.from(data.subarray(0, 64))) + 40;
      };
      const mintA = base58.decode(run.tokens.mintA.address);
      const planted1 = aEntries.slice(0, 2).map((entry) => {
        const bytes = new Uint8Array(rawBytes(entry));
        bytes.set(mintA, plantAt(entry));
        return { entry, bytes };
      });
      const control1Detect = planted1.map(({ entry, bytes }) => detect(entry, bytes).includes(run.tokens.mintA.address));
      const control1 = gates(population.map((tx) => planted1.find(({ entry }) => entry.signature === tx.id) ? { ...tx, bytes: planted1.find(({ entry }) => entry.signature === tx.id)!.bytes } : tx));
      const control1Hits = control1.gate1.hits.filter((hit) => planted1.some(({ entry }) => entry.label === hit.a) && planted1.some(({ entry }) => entry.label === hit.b));

      const samePairs: [Evidence, Evidence][] = [];
      for (const label of LABELS) for (let i = 0; i < 10; i++) for (let j = i + 1; j < 10; j++) samePairs.push([byAsset[label][i]!, byAsset[label][j]!]);
      // Anchors: offsets where all 30 transactions carry the same 30 fixed bytes [o−14, o+16),
      // spaced so their windows never overlap. A pair gets one fresh 2-byte value at the same
      // anchor in both transactions, so the windows over it occur in that pair only.
      const raws = views.map(({ entry }) => rawBytes(entry));
      const masks = population.map((tx) => tx.masked);
      const sameLength = raws.every((bytes) => bytes.length === raws[0]!.length);
      const anchorOffsets: number[] = [];
      if (sameLength) {
        for (let at = 14; at + 16 <= raws[0]!.length; at++) {
          if (anchorOffsets.length > 0 && at < anchorOffsets.at(-1)! + 32) continue;
          let fixed = true;
          for (let byte = at - 14; byte < at + 16 && fixed; byte++) fixed = raws.every((bytes, tx) => bytes[byte] === raws[0]![byte] && masks[tx]![byte] === 0);
          if (fixed) anchorOffsets.push(at);
        }
      }
      const used = new Map<string, Set<number>>();
      const plants2 = new Map<string, Uint8Array>();
      let attempted2 = 0;
      let applied2 = 0;
      samePairs.forEach(([a, b], index) => {
        if (index % 5 !== 0) return;
        attempted2++;
        const taken = (entry: Evidence) => used.get(entry.signature) ?? new Set<number>();
        const at = anchorOffsets.find((offset) => !taken(a).has(offset) && !taken(b).has(offset));
        if (at === undefined) return;
        const value = Uint8Array.of(0xa0 + (index % 32), index % 251);
        for (const entry of [a, b]) {
          const bytes = plants2.get(entry.signature) ?? new Uint8Array(rawBytes(entry));
          bytes.set(value, at);
          plants2.set(entry.signature, bytes);
          used.set(entry.signature, taken(entry).add(at));
        }
        applied2++;
      });
      const control2 = gates(population.map((tx) => (plants2.has(tx.id) ? { ...tx, bytes: plants2.get(tx.id)! } : tx)));

      const copy = byAsset.SOL[0]!;
      const vaultIndex = copy.instructions.findIndex((instruction) => instruction.programId === VAULT_PROGRAM_ID);
      const withMint: Evidence = {
        ...copy,
        signature: `${copy.signature}-mint-added` as Signature,
        accounts: [...copy.accounts, { address: run.tokens.mintA.address, signer: false, writable: false, source: "static", preLamports: 0, postLamports: 0 }],
        instructions: copy.instructions.map((instruction, index) => (index === vaultIndex ? { ...instruction, accounts: [...instruction.accounts, run.tokens.mintA.address] } : instruction)),
      };
      const control3Counts = addressCounts([...all.map(({ entry }) => entry), withMint]);
      const control3Reported = instructionView(withMint, control3Counts).lines.join("\n") !== instructionView(copy, control3Counts).lines.join("\n");

      await writeFile(
        join(EVIDENCE_DIR, "invisibility.json"),
        json({
          transfers: views.map(({ label, entry }) => ({ asset: label, signature: entry.signature, file: entry.file })),
          a_instructionView: { distinct: distinctViews.size, view: views[0]!.view.lines },
          b_messageOrder: { rule: "fee payer; then signers before non-signers; then writable before read-only; then @solana/kit getAddressComparator()", reproduced: orders.filter((order) => order.matches).length },
          c_identical: { dataLengths: { distinct: lengthsDistinct, value: dataLengths(views[0]!.entry) }, logs: { distinct: logsDistinct, value: strippedLogs(views[0]!.entry) }, signatureCounts: signaturesDistinct, tokenBalanceEntries: tokenEntries },
          d_ranges: { size: ranges["size"], computeUnits: ranges["computeUnits"], perAccountLamports: perAccount, failures: rangeFailures },
          e_mintHits: mintHits,
          f_gates: { threshold: real.threshold, gate1: real.gate1, gate2: real.gate2, weakLinks: real.weak },
          g_controls: {
            mintInData: { copies: planted1.map(({ entry }) => entry.label), detectorReports: control1Detect, gate1Hits: control1Hits.length },
            twoByteField: { attempted: attempted2, applied: applied2, k: control2.gate2.k, n: control2.gate2.n, p0: control2.gate2.p0, probability: control2.gate2.probability, weakLinks: control2.weak },
            mintInAccountList: { reported: control3Reported },
          },
        }),
      );
      run.report.section(
        "Test 3: asset invisibility",
        [
          `Population: ${views.length} single-input transfers, 10 per asset, from one sender whose change funds the next. A per-transaction address is one only that transaction names (its placeholder is P<n> by first appearance); every other address is kept.`,
          "",
          "| Check | Result |",
          "|-------|--------|",
          `| (a) instruction view (accounts of every outer and inner instruction, in order) | ${distinctViews.size} distinct view(s) across 30 |`,
          `| (b) message order recomputed by one rule | ${orders.filter((order) => order.matches).length}/30 reproduced |`,
          `| (c) data length per instruction / number-free logs / signature count / token-balance entries | ${lengthsDistinct} / ${logsDistinct} / ${signaturesDistinct} distinct; ${tokenEntries} entries |`,
          `| (d) ranges of size, compute units and per-account lamport change, all three pairs | ${rangeFailures.length === 0 ? "all overlap" : rangeFailures.join(", ")} |`,
          `| (e) mint bytes, 16-byte windows or base58 in bytes or logs | ${mintHits.length === 0 ? "none" : mintHits.join("; ")} |`,
          `| (f) gate 1 (same-asset pairs) | ${real.gate1.hits.length} windows |`,
          `| (f) gate 2 | k=${real.gate2.k} of n=${real.gate2.n} same-asset pairs; p0=${real.gate2.p0.toFixed(4)} (${real.gate2.diffK}/${real.gate2.diffN} different-asset pairs); P=${real.gate2.probability.toPrecision(3)} |`,
          `| (g) control: mint A planted in the instruction data of 2 copies of A's transfers | detector (e) reports ${control1Detect.filter(Boolean).length}/2; gate 1 reports ${control1Hits.length} windows on the planted pair |`,
          `| (g) control: matching 2-byte field in every fifth same-asset pair | ${applied2}/${attempted2} planted; k=${control2.gate2.k}, P=${control2.gate2.probability.toExponential(2)} |`,
          `| (g) control: mint A added to a copy's account list | instruction view ${control3Reported ? "differs (reported)" : "unchanged (not reported)"} |`,
          "",
          `Evidence only, no pass or fail: pairs sharing a rare window with at least ${real.weak.minVarying} varying bytes. Real data: related (same-asset) ${real.weak.relatedK}/${real.weak.relatedN} (${(real.weak.relatedK / real.weak.relatedN).toFixed(4)}), unrelated ${real.weak.unrelatedK}/${real.weak.unrelatedN} (${(real.weak.unrelatedK / real.weak.unrelatedN).toFixed(4)}). Control 2: related ${control2.weak.relatedK}/${control2.weak.relatedN} (${(control2.weak.relatedK / control2.weak.relatedN).toFixed(4)}), unrelated ${control2.weak.unrelatedK}/${control2.weak.unrelatedN} (${(control2.weak.unrelatedK / control2.weak.unrelatedN).toFixed(4)}).`,
        ].join("\n"),
      );
      expect(distinctViews.size, "(a)").toBe(1);
      expect(lengthsDistinct, "(c) data lengths").toBe(1);
      expect(logsDistinct, "(c) logs").toBe(1);
      expect(signaturesDistinct, "(c) signatures").toBe(1);
      expect(tokenEntries, "(c) token balances").toBe(0);
      expect(rangeFailures, "(d)").toEqual([]);
      expect(mintHits, "(e)").toEqual([]);
      expect(real.gate1.hits, "(f) gate 1").toEqual([]);
      expect(real.gate2.probability, "(f) gate 2").toBeGreaterThanOrEqual(ALPHA);
      expect(control1Detect, "(g) detector (e) reports the planted mint").toEqual([true, true]);
      expect(control1Hits.length, "(g) gate 1 reports the planted mint").toBeGreaterThan(0);
      expect(applied2, "(g) every attempted 2-byte plant applied").toBe(attempted2);
      expect(control2.gate2.probability, "(g) gate 2 fails on the planted 2-byte fields").toBeLessThan(ALPHA);
      expect(control3Reported, "(g) (a) reports the added mint").toBe(true);
      return {
        actual:
          `(a) 1 instruction view for all 30; (b) the rule reproduces 30/30; (c) identical data lengths, inner layout, number-free logs (${strippedLogs(views[0]!.entry).length} lines), ${views[0]!.entry.signatures.length} signature(s), 0 token-balance entries; ` +
          `(d) sizes ${[...new Set(views.map(({ entry }) => entry.transactionSize))].join("/")} bytes, compute units ${Math.min(...ranges["computeUnits"]!.SOL, ...ranges["computeUnits"]!.A, ...ranges["computeUnits"]!.B)}–${Math.max(...ranges["computeUnits"]!.SOL, ...ranges["computeUnits"]!.A, ...ranges["computeUnits"]!.B)}, all ranges overlap; (e) no mint bytes; ` +
          `(f) gate 1: 0 windows; gate 2: k=${real.gate2.k}/${real.gate2.n}, p0=${real.gate2.p0.toFixed(4)}, P=${real.gate2.probability.toPrecision(3)}; (g) mint in data: detector 2/2, gate 1 ${control1Hits.length} windows; 2-byte field: ${applied2}/${attempted2} planted, P=${control2.gate2.probability.toExponential(2)}; mint in account list: reported.`,
        signatures: [byAsset.SOL[0]!, byAsset.A[0]!, byAsset.B[0]!].map(ref),
        leakage: "A private transfer shows no mint, no token balance, and the same instruction view, sizes and logs whatever its asset.",
      };
    });
  });

  it("4 · asset binding", { timeout: 2_400_000 }, async () => {
    await run.report.run("4", async () => {
      const m = freshMnemonics();
      const [alice, bob] = [await open(m.alice), await open(m.bob)];
      const bobAddress = await bob.address();
      const book = await AssetBook.load(run.conn);
      const infoA = await checkMint(run.conn, book, run.tokens.mintA.address);
      const infoB = await checkMint(run.conn, book, run.tokens.mintB.address);
      await alice.shield({ from: run.holder, asset: infoA.mint, amount: 400_000n });
      await alice.shield({ from: run.holder, asset: infoA.mint, amount: 300_000n });
      await alice.shield({ from: run.funder.signer, asset: SOL, amount: 30_000_000n });
      const notes = await alice.vaultUtxos();
      const noteA = notes.filter((utxo) => !utxo.spent && utxo.assetId === infoA.assetId && utxo.amount > 0n).sort((x, y) => (x.amount > y.amount ? -1 : 1));
      const noteSol = notes.find((utxo) => !utxo.spent && utxo.assetId === 1n && utxo.amount > 0n)!;
      expect(noteA.length).toBe(2);
      const keys = await B2Keys.fromMnemonic(m.alice);
      const vault = await vaultAuthority(VAULT_PROGRAM_ID);
      const recipient = await generateKeyPairSigner();
      const ataA = await getAssociatedTokenAddress(recipient.address, infoA.mint, TOKEN_PROGRAM);
      const ataB = await getAssociatedTokenAddress(recipient.address, infoB.mint, TOKEN_PROGRAM);
      run.recorder.annotate(recipient.address, "binding recipient (public)");
      for (const mint of [infoA.mint, infoB.mint]) {
        await sendUnchecked([await getCreateAssociatedTokenAccountInstructionAsync({ payer: run.sponsor.signer, owner: recipient.address, mint, tokenProgram: TOKEN_PROGRAM })]);
      }
      let index = 400;
      const claimAt = async (at: number) => {
        const secret = keys.vaultSecret(at);
        try {
          return await vaultClaim(DEFAULT_VAULT_CONFIG, secret);
        } finally {
          secret.fill(0);
        }
      };
      const secretOf = (utxo: FoundVaultUtxo) => (utxo.source === "address" ? keys.addressSecret() : keys.vaultSecret(utxo.index));
      const transferStatement = async (inputs: readonly FoundVaultUtxo[], amount: bigint) => {
        const at = index++;
        const total = inputs.reduce((sum, utxo) => sum + utxo.amount, 0n);
        return buildVaultStatement({
          kind: "transfer",
          conn: run.conn,
          config: DEFAULT_VAULT_CONFIG,
          sponsor: run.sponsor.signer,
          sender: keys.receiveKeypair(at),
          assets: book.registry,
          inputs: inputs.map((utxo) => ({ utxo, secret: secretOf(utxo) })),
          request: decodeVaultPayee(bobAddress),
          paymentAmount: amount,
          change: { claim: await claimAt(at), amount: total - amount },
        });
      };
      const unshieldStatement = async (utxo: FoundVaultUtxo, amount: bigint) => {
        const at = index++;
        return buildVaultStatement({
          kind: "unshield",
          conn: run.conn,
          config: DEFAULT_VAULT_CONFIG,
          sponsor: run.sponsor.signer,
          sender: keys.receiveKeypair(at),
          assets: book.registry,
          utxo,
          secret: secretOf(utxo),
          payoutAmount: amount,
          change: { claim: await claimAt(at), amount: utxo.amount - amount },
          account: ataA,
        });
      };
      const legOf = (statement: VaultStatement) => statement.spp.externalData.interfaceTransfers[0] as Extract<SettlementTransfer, { kind: "spl" }>;
      const asLeg = (leg: Extract<SettlementTransfer, { kind: "spl" }>) => ({ mint: leg.mint, isDeposit: leg.isDeposit, amount: leg.amount, account: leg.tokenAccount });

      // Layer 1: the false statements, built from real coins with well-formed commitments.
      const layer1: Record<string, unknown> = {};
      const checks: string[] = [];
      {
        const honest = await transferStatement([noteA[0]!], 50_000n);
        const sanity = await rawPublicHash(honest.publicFields, honest.spp.privateTxHash(), []);
        checks.push(`honest transfer public hash recomputed: ${hex(sanity) === hex(new Uint8Array(honest.program.publicHash))}`);
        for (const [name, mint, assetId] of [["a", infoB.mint, infoB.assetId], ["b", SOL_MINT, 1n]] as const) {
          const forged = forgedSpp(honest.spp, { outputs: honest.spp.outputs.map((output) => inAsset(output, mint as Address, assetId)) });
          const program = await rawProve(honest.circuit, new Uint8Array(honest.program.proofInputs), await rawPublicHash(honest.publicFields, forged.privateTxHash(), []));
          layer1[name] = { statement: `spend ${noteA[0]!.amount} of A; outputs ${honest.spp.outputs.map((output) => output.amount).join(" + ")} in ${name === "a" ? "B" : "SOL"}`, programProof: program, privacyProof: await trySpp(honest, forged) };
        }
      }
      {
        const pairStatement = await transferStatement([noteA[0]!, noteA[1]!], 50_000n);
        const solStatement = await transferStatement([noteSol], 1_000_000n);
        const forged = forgedSpp(pairStatement.spp, { inputUtxos: [pairStatement.spp.inputUtxos[0]!, solStatement.spp.inputUtxos[0]!] });
        const at = index++;
        const raw = (await callVaultHelper(RAW_ARTIFACTS, "rawTransfer", {
          sender: vault.address(keys.receiveKeypair(at).viewingPublicKey()).toBytes(),
          payer: run.sponsor.address,
          blindingSeed: new Uint8Array(32).fill(7),
          outputTreeId: run.conn.client.treeId,
          inputs: [noteA[0]!, noteSol].map((utxo) => ({ utxo: utxo.walletUtxo, claim: utxo.claim, secret: secretOf(utxo) })),
          paymentAmount: 50_000n,
          paymentClaim: decodeVaultPayee(bobAddress).claim,
          paymentViewingPubkey: decodeVaultPayee(bobAddress).viewingPublicKey.toBytes(),
          changeAmount: noteA[0]!.amount + noteSol.amount - 50_000n,
          changeClaim: await claimAt(at),
        })) as { proofInputs: Uint8Array; circuit: string; publicFields: Uint8Array[] };
        const program = await rawProve(raw.circuit, new Uint8Array(raw.proofInputs), await rawPublicHash(raw.publicFields.map((field) => new Uint8Array(field)), forged.privateTxHash(), []));
        layer1["c"] = { statement: `inputs ${noteA[0]!.amount} of A and ${noteSol.amount} of SOL; outputs 50000 + ${noteA[0]!.amount + noteSol.amount - 50_000n} as one asset`, programProof: program, privacyProof: await trySpp(pairStatement, forged) };
      }
      {
        const honest = await unshieldStatement(noteA[1]!, 20_000n);
        const leg = legOf(honest);
        const sanity = await rawPublicHash(honest.publicFields, honest.spp.privateTxHash(), [asLeg(leg)]);
        checks.push(`honest unshield public hash recomputed: ${hex(sanity) === hex(new Uint8Array(honest.program.publicHash))}`);
        const legB = { ...leg, mint: infoB.mint, tokenAccount: ataB };
        const forgedD = forgedSpp(honest.spp, { legs: [legB] });
        layer1["d"] = {
          statement: `spend ${noteA[1]!.amount} of A; pay 20000 of B to the recipient's B token account`,
          programProof: await rawProve(honest.circuit, new Uint8Array(honest.program.proofInputs), await rawPublicHash(honest.publicFields, forgedD.privateTxHash(), [asLeg(legB)])),
          privacyProof: await trySpp(honest, forgedD),
        };
        const legE = { ...leg, amount: noteA[1]!.amount + 1n };
        const forgedE = forgedSpp(honest.spp, { legs: [legE] });
        const at = index++;
        const raw = (await callVaultHelper(RAW_ARTIFACTS, "rawUnshield", {
          sender: vault.address(keys.receiveKeypair(at).viewingPublicKey()).toBytes(),
          payer: run.sponsor.address,
          blindingSeed: new Uint8Array(32).fill(9),
          outputTreeId: run.conn.client.treeId,
          vault: { utxo: noteA[1]!.walletUtxo, claim: noteA[1]!.claim, secret: secretOf(noteA[1]!) },
          recipient: addressBytes(ataA),
          payoutAmount: noteA[1]!.amount + 1n,
          changeAmount: 0n,
          changeClaim: await claimAt(at),
          zeroClaim: await claimAt(index++),
        })) as { proofInputs: Uint8Array; circuit: string; publicFields: Uint8Array[] };
        layer1["e"] = {
          statement: `spend ${noteA[1]!.amount} of A; pay ${noteA[1]!.amount + 1n} of A, change 0`,
          programProof: await rawProve(raw.circuit, new Uint8Array(raw.proofInputs), await rawPublicHash(raw.publicFields.map((field) => new Uint8Array(field)), forgedE.privateTxHash(), [asLeg(legE)])),
          privacyProof: await trySpp(honest, forgedE),
        };
      }
      const bothMade = Object.entries(layer1).filter(([, value]) => {
        const entry = value as { programProof: RawProve; privacyProof: { proved: boolean } };
        return entry.programProof.proved && entry.privacyProof.proved;
      });

      // Layer 2: honest transactions of each kind, altered before sending.
      const layer2: Record<string, ChainOutcome & { change: string }> = {};
      {
        const prepared = await alice.prepareVaultTransfer(bobAddress, 40_000n, { inputs: [noteA[0]!] });
        const decoded = decodeVaultInstruction(new Uint8Array(prepared.instruction.data!));
        for (const [name, mint, assetId] of [["a", infoB.mint, infoB.assetId], ["b", SOL_MINT, 1n]] as const) {
          let data: Uint8Array = new Uint8Array(prepared.instruction.data!);
          prepared.created.forEach((output, slot) => {
            data = patched(data, decoded.outputs[slot]!.utxoHash.offset, inAsset(output, mint as Address, assetId).hash(run.conn.client.treeId));
          });
          layer2[name] = { change: `both output commitments replaced by the same outputs in ${name === "a" ? "B" : "SOL"} (bytes ${decoded.outputs.map((output) => output.utxoHash.offset).join(", ")})`, ...(await sendTampered("4", `${name}-outputs-in-${name === "a" ? "B" : "SOL"}`, async () => [{ ...prepared.instruction, data }])) };
        }
      }
      {
        const prepared = await alice.prepareVaultTransfer(bobAddress, 40_000n, { inputs: [noteA[0]!, noteA[1]!] });
        const data = new Uint8Array(prepared.instruction.data!);
        const at = Buffer.from(data).indexOf(Buffer.from(noteA[1]!.nullifier));
        expect(at, "the second input's nullifier is in the instruction").toBeGreaterThan(0);
        layer2["c"] = { change: `second input's nullifier (byte ${at}) replaced by a SOL coin's`, ...(await sendTampered("4", "c-second-input-sol", async () => [{ ...prepared.instruction, data: patched(data, at, noteSol.nullifier) }])) };
      }
      {
        const unshieldPrepared = async (amount: bigint) => {
          const at = index++;
          const secret = secretOf(noteA[1]!);
          try {
            return await prepareVaultUnshield({ conn: run.conn, config: DEFAULT_VAULT_CONFIG, sponsor: run.sponsor.signer, sender: keys.receiveKeypair(at), assets: book.registry, asset: infoA, utxo: noteA[1]!, secret, payoutAmount: amount, change: { claim: await claimAt(at), amount: noteA[1]!.amount - amount }, to: recipient.address, forbidden: [] });
          } finally {
            secret.fill(0);
          }
        };
        const d = await unshieldPrepared(20_000n);
        const swap: Record<string, string> = { [infoA.mint]: infoB.mint, [infoA.splInterface!]: infoB.splInterface!, [ataA]: ataB };
        layer2["d"] = { change: "mint, SPL interface and recipient token account replaced by B's", ...(await sendTampered("4", "d-pays-B", async () => [...(d.preInstructions ?? []), { ...d.instruction, accounts: (d.instruction.accounts ?? []).map((meta) => (swap[meta.address] ? { ...meta, address: swap[meta.address] as Address } : meta)) }])) };
        const e = await unshieldPrepared(20_000n);
        const leg = decodeVaultInstruction(new Uint8Array(e.instruction.data!)).interfaceTransfers[0]!;
        layer2["e"] = { change: `public amount ${leg.amount} → ${leg.amount + 1n} (bytes ${leg.amountOffset}–${leg.amountOffset + 7})`, ...(await sendTampered("4", "e-amount-plus-one", async () => [...(e.preInstructions ?? []), { ...e.instruction, data: patched(new Uint8Array(e.instruction.data!), leg.amountOffset, u64le(leg.amount + 1n)) }])) };
      }
      keys.destroy();

      const walletC = await refusal(alice.vaultTransfer(bobAddress, 1n, { inputs: [noteA[0]!, noteSol] }), run.recorder.roles);
      const walletE = await refusal(alice.unshield({ to: recipient.address, asset: infoA.mint, amount: noteA[0]!.amount + 1n }), run.recorder.roles);
      await writeFile(join(EVIDENCE_DIR, "binding.json"), json({ checks, layer1, layer2, wallet: { c: walletC, e: walletE } }));

      const layer1Line = (name: string) => {
        const entry = layer1[name] as { programProof: RawProve; privacyProof: { proved: boolean; refusedBy?: string; error?: string } };
        const failure = entry.programProof.failure ?? "";
        const where = (/\n\s+(in [^\n]+)/.exec(failure) ?? /\n\s+(src\/[^\n]+)/.exec(failure))?.[1]?.trim().replace(/\s+/g, " ");
        const program = entry.programProof.proved ? `program proof made (verifies: ${entry.programProof.verifies})` : `program proof refused by the vault circuit (Xark: ${(entry.programProof.failure ?? "").split("\n")[0]}${where ? `, ${where}` : ""})`;
        const constraint = (entry.privacyProof as { proverLog?: readonly string[] }).proverLog?.map((line) => /constraint #\d+ is not satisfied[^"]*/.exec(line)?.[0]).find(Boolean);
        const privacy = entry.privacyProof.proved ? "privacy proof made" : `privacy proof refused by ${entry.privacyProof.refusedBy}${constraint ? ` (${constraint})` : `: ${entry.privacyProof.error}`}`;
        return `(${name}) ${program}; ${privacy}`;
      };
      run.report.section(
        "Test 4: asset binding",
        [
          `Checks of the raw hash: ${checks.join("; ")}.`,
          "",
          "| Case | False statement | Layer 1: who refuses each proof | Layer 2: change, outcome, error |",
          "|------|-----------------|----------------------------------|--------------------------------|",
          ...["a", "b", "c", "d", "e"].map((name) => {
            const outcome = layer2[name]!;
            return `| (${name}) | ${(layer1[name] as { statement: string }).statement} | ${layer1Line(name).slice(4).replaceAll("|", "\\|")} | ${outcome.change}; ${outcome.status}${outcome.attempts > 1 ? ` after ${outcome.attempts} attempts` : ""}${outcome.failure ? `: ${outcome.failure}` : ""}${outcome.file ? ` ([evidence](evidence/m6/${outcome.file}))` : ""} |`;
          }),
          "",
          `Wallet: (c) ${walletC.code} (${walletC.stage}); (e) ${walletE.code} (${walletE.stage}).`,
        ].join("\n"),
      );
      if (bothMade.length > 0) throw new Blocked(`STOP (4): both proofs were made for case(s) ${bothMade.map(([name]) => name).join(", ")}`);
      expect(checks.every((check) => check.endsWith("true")), "the raw public hash recomputes the honest statements").toBe(true);
      for (const name of ["a", "b", "c", "d", "e"]) {
        const outcome = layer2[name]!;
        if (outcome.status === "not run") throw new Error(`layer 2 (${name}) was dropped three times: not run`);
        if (outcome.status === "landed") throw new Blocked(`STOP (4): layer 2 (${name}) landed: ${outcome.signature}`);
      }
      expect(walletC.code).toBe("ASSET_MISMATCH");
      expect(walletE.code).toBe("INSUFFICIENT_FUNDS");
      return {
        actual: `${["a", "b", "c", "d", "e"].map(layer1Line).join(" ")} Layer 2: all five included in a block and refused: ${["a", "b", "c", "d", "e"].map((name) => `(${name}) ${layer2[name]!.failure ?? JSON.stringify(layer2[name]!.err)}`).join("; ")}. Wallet: (c) ASSET_MISMATCH, (e) INSUFFICIENT_FUNDS.`,
        signatures: ["a", "b", "c", "d", "e"].filter((name) => layer2[name]!.signature).map((name) => ({ label: `(${name}) refused`, signature: layer2[name]!.signature!, file: layer2[name]!.file! })),
        leakage: "None: each attempt fails before any state changes.",
      };
    });
  });

  it("5 · payout tampering", { timeout: 1_200_000 }, async () => {
    await run.report.run("5", async () => {
      const m = freshMnemonics();
      const alice = await open(m.alice);
      const book = await AssetBook.load(run.conn);
      const infoA = await checkMint(run.conn, book, run.tokens.mintA.address);
      const infoB = await checkMint(run.conn, book, run.tokens.mintB.address);
      await alice.shield({ from: run.holder, asset: infoA.mint, amount: 300_000n });
      const note = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.assetId === infoA.assetId && utxo.amount > 0n)!;
      const keys = await B2Keys.fromMnemonic(m.alice);
      const recipient = await generateKeyPairSigner();
      const other = await generateKeyPairSigner();
      const otherAta = await getAssociatedTokenAddress(other.address, infoA.mint, TOKEN_PROGRAM);
      const honestAta = await getAssociatedTokenAddress(recipient.address, infoA.mint, TOKEN_PROGRAM);
      await sendUnchecked([await getCreateAssociatedTokenAccountInstructionAsync({ payer: run.sponsor.signer, owner: other.address, mint: infoA.mint, tokenProgram: TOKEN_PROGRAM })]);
      const secret = keys.addressSecret();
      const changeSecret = keys.vaultSecret(500);
      let prepared: Awaited<ReturnType<typeof prepareVaultUnshield>>;
      try {
        prepared = await prepareVaultUnshield({
          conn: run.conn,
          config: DEFAULT_VAULT_CONFIG,
          sponsor: run.sponsor.signer,
          sender: keys.receiveKeypair(500),
          assets: book.registry,
          asset: infoA,
          utxo: note,
          secret,
          payoutAmount: 50_000n,
          change: { claim: await vaultClaim(DEFAULT_VAULT_CONFIG, changeSecret), amount: note.amount - 50_000n },
          to: recipient.address,
          forbidden: [],
        });
      } finally {
        secret.fill(0);
        changeSecret.fill(0);
        keys.destroy();
      }
      const data = new Uint8Array(prepared.instruction.data!);
      const decoded = decodeVaultInstruction(data);
      const leg = decoded.interfaceTransfers[0]!;
      const layout = {
        tag: decoded.tag,
        programProof: { offset: decoded.programProof.offset, length: decoded.programProof.length },
        vaultBump: decoded.vaultBump,
        transactOffset: decoded.transactOffset,
        expiryUnixTs: decoded.expiryUnixTs,
        txViewingPk: { offset: decoded.txViewingPk.offset, length: decoded.txViewingPk.length },
        salt: { offset: decoded.salt.offset, length: decoded.salt.length },
        interfaceTransfers: decoded.interfaceTransfers,
        outputs: decoded.outputs.map((output) => ({ utxoHash: output.utxoHash.offset, dataLength: output.dataLength })),
        messages: decoded.messages.map((message) => ({ viewTag: message.viewTag.offset, data: message.data.offset })),
        privateTxHash: { offset: decoded.privateTxHash.offset },
        dataLength: data.length,
      };
      expect(leg.kind).toBe("splWithdrawal");
      expect(leg.amount).toBe(50_000n);
      const attempts: Record<string, ChainOutcome & { change: string }> = {};
      const accountsWith = (swap: Record<string, string>) => (prepared.instruction.accounts ?? []).map((meta) => (swap[meta.address] ? { ...meta, address: swap[meta.address] as Address } : meta));
      attempts["recipient token account"] = { change: `${honestAta} → ${otherAta} (another token account of mint A)`, ...(await sendTampered("5", "recipient-token-account", async () => [...(prepared.preInstructions ?? []), { ...prepared.instruction, accounts: accountsWith({ [honestAta]: otherAta }) }])) };
      attempts["mint and SPL interface"] = { change: "mint A and its SPL interface → mint B and its SPL interface", ...(await sendTampered("5", "mint-and-interface-B", async () => [...(prepared.preInstructions ?? []), { ...prepared.instruction, accounts: accountsWith({ [infoA.mint]: infoB.mint, [infoA.splInterface!]: infoB.splInterface! }) }])) };
      attempts["amount"] = { change: `decoded amount at bytes ${leg.amountOffset}–${leg.amountOffset + 7}: ${leg.amount} → ${leg.amount - 1n}`, ...(await sendTampered("5", "amount-minus-one", async () => [...(prepared.preInstructions ?? []), { ...prepared.instruction, data: patched(data, leg.amountOffset, u64le(leg.amount - 1n)) }])) };
      await writeFile(join(EVIDENCE_DIR, "tampering.json"), json({ layout, attempts }));
      const landed = Object.entries(attempts).filter(([, outcome]) => outcome.status === "landed");
      if (landed.length > 0) throw new Blocked(`STOP (5): ${landed.map(([name]) => name).join(", ")} landed; unbound bytes: ${landed.map(([, outcome]) => outcome.change).join("; ")}`);
      const dropped = Object.entries(attempts).filter(([, outcome]) => outcome.status === "not run");
      if (dropped.length > 0) throw new Error(`${dropped.map(([name]) => name).join(", ")}: dropped three times, not run`);
      return {
        actual: `Layout: tag at 0, program proof 1–128, vault bump 129, transact data from ${decoded.transactOffset}; leg ${leg.kind} amount ${leg.amount} at bytes ${leg.amountOffset}–${leg.amountOffset + 7}. ${Object.entries(attempts).map(([name, outcome]) => `${name}: ${outcome.change}; included and refused: ${outcome.failure ?? JSON.stringify(outcome.err)}`).join(". ")}.`,
        signatures: Object.entries(attempts).map(([name, outcome]) => ({ label: name, signature: outcome.signature!, file: outcome.file! })),
        leakage: "None: each attempt fails before any state changes.",
      };
    });
  });

  it("6 · forged asset", { timeout: 1_200_000 }, async () => {
    await run.report.run("6", async () => {
      const m = freshMnemonics();
      const [sender, recipient] = [await open(m.alice), await open(m.bob)];
      const recipientAddress = await recipient.address();
      const book = await AssetBook.load(run.conn);
      const idA = book.get(run.tokens.mintA.address).assetId;
      await sender.shield({ from: run.holder, asset: run.tokens.mintA.address, amount: 200_000n });
      await sender.shield({ from: run.holder, asset: run.tokens.mintB.address, amount: 2_000_000_000n });
      await sender.send({ to: recipientAddress, asset: run.tokens.mintA.address, amount: 10_000n });
      const before = await recipient.balances();
      const coinOf = async (mint: Address) => (await sender.vaultUtxos()).find((utxo) => !utxo.spent && utxo.assetId === book.get(mint).assetId && utxo.amount > 0n)!;
      const forgedAsset = await sender.prepareVaultTransfer(recipientAddress, 20_000n, { inputs: [await coinOf(run.tokens.mintB.address)], forgePayload: { assetId: idA } });
      const sentAsset = await sendPreparedVault(run.conn, forgedAsset);
      const assetEntry = await capture(sentAsset.signature, "6", "payload-names-A-commitment-holds-B");
      const forgedAmount = await sender.prepareVaultTransfer(recipientAddress, 20_000n, { inputs: [await coinOf(run.tokens.mintA.address)], forgePayload: "amount" });
      const sentAmount = await sendPreparedVault(run.conn, forgedAmount);
      const amountEntry = await capture(sentAmount.signature, "6", "payload-wrong-amount");
      const after = await recipient.balances();
      const accepted = (await recipient.vaultUtxos()).filter((utxo) => utxo.signature === sentAsset.signature || utxo.signature === sentAmount.signature);
      const show = (rows: readonly { asset: AssetName; amount: bigint }[]) => rows.map((row) => `${row.asset === SOL ? "SOL" : row.asset === run.tokens.mintA.address ? "A" : row.asset === run.tokens.mintB.address ? "B" : row.asset} ${row.amount}`).join(", ") || "nothing";
      await writeFile(join(EVIDENCE_DIR, "forged.json"), json({ before, after, accepted: accepted.length, forgedAsset: assetEntry.file, forgedAmount: amountEntry.file }));
      expect(assetEntry.err).toBeNull();
      expect(amountEntry.err).toBeNull();
      expect(accepted).toEqual([]);
      expect(show(after)).toBe(show(before));
      return {
        actual: `Both forged outputs landed (the payload is outside both proofs' statements of value). The recipient's scan accepted neither; balances before: ${show(before)}; after: ${show(after)}.`,
        signatures: [ref(assetEntry), ref(amountEntry)],
        leakage: "None beyond an ordinary private transfer.",
      };
    });
  });

  it("7 · Token-2022 is refused before anything is sent", { timeout: 120_000 }, async () => {
    await run.report.run("7", async () => {
      const wallet = await open(freshMnemonics().alice);
      const isTx = (entry: NetworkRequest) => /"method":"(sendTransaction|simulateTransaction)"/.test(entry.body);
      const before = run.log.filter(isTx).length;
      const result = await refusal(wallet.shield({ from: run.holder, asset: run.tokens.token2022.address, amount: 1n }), run.recorder.roles);
      const after = run.log.filter(isTx).length;
      expect(result.code).toBe("TOKEN_PROGRAM_UNSUPPORTED");
      expect(after).toBe(before);
      return { actual: `TOKEN_PROGRAM_UNSUPPORTED (${result.stage}); simulate and send requests before and after: ${before} and ${after}.`, signatures: [], leakage: "None: nothing was sent." };
    });
  });

  it("8 · recovery from the seed", { timeout: 1_800_000 }, async () => {
    await run.report.run("8", async () => {
      const m = freshMnemonics();
      const [erin, frank] = [await open(m.erin), await open(m.frank)];
      const [erinAddress, frankAddress] = [await erin.address(), await frank.address()];
      const mintA = run.tokens.mintA.address;
      const record: string[] = [];
      await erin.shield({ from: run.funder.signer, asset: SOL, amount: 15_000_000n });
      record.push(`shield:SOL:15000000`);
      await erin.shield({ from: run.holder, asset: mintA, amount: 80_000n });
      record.push(`shield:${mintA}:80000`);
      await erin.send({ to: frankAddress, asset: mintA, amount: 20_000n });
      record.push(`sent:${mintA}:20000`);
      await frank.shield({ from: run.funder.signer, asset: SOL, amount: 9_000_000n });
      await frank.send({ to: erinAddress, asset: SOL, amount: 4_000_000n });
      record.push(`received:SOL:4000000`);
      const balances = await erin.balances();
      erin.destroy();

      const log: NetworkRequest[] = [];
      const conn = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => log.push(entry) });
      const cacheDir = await mkdtemp(join(tmpdir(), "b2-history-"));
      try {
        const restored = await open(m.erin, { conn, transactionCache: new FileTransactionCache(cacheDir) });
        const recovery = await restored.recover();
        const balances2 = await restored.balances();
        const history = await restored.history();
        const key = await restored.addressKey();

        const listing = new Set<string>();
        let before: Signature | undefined;
        for (;;) {
          const page = await run.conn.client.solanaRpc.getSignaturesForAddress(run.conn.client.tree, { limit: 1000, ...(before ? { before } : {}) }).send();
          for (const entry of page) if (entry.err === null) listing.add(entry.signature);
          if (page.length < 1000) break;
          before = page.at(-1)!.signature;
        }
        const vaultTagged = new Set((await vaultTaggedTransactions(run.conn, DEFAULT_VAULT_CONFIG)).map((tx) => tx.txSignature as string));
        const context = { vaultTagForms: encodings(base58.decode(run.vaultTag)), tree: run.conn.client.tree, listing, vaultTagged };
        const kinds = classifyRequests(log, context);
        const needles: { name: string; forms: string[] }[] = [
          { name: "V", forms: [...encodings(key.viewingPublicKey), ...encodings(key.viewingPublicKey.subarray(1))] },
          { name: "C", forms: encodings(key.claim) },
          { name: "address", forms: [erinAddress] },
        ];
        for (const utxo of recovery.vault) {
          needles.push({ name: `R (i=${utxo.index})`, forms: encodings(utxo.r) });
          needles.push({ name: `one-time key (i=${utxo.index})`, forms: encodings(utxo.onetimeKey) });
          needles.push({ name: `nullifier (i=${utxo.index})`, forms: encodings(utxo.nullifier) });
          needles.push({ name: `UTXO hash (i=${utxo.index})`, forms: encodings(utxo.utxoHash) });
        }
        for (const note of recovery.oneTimeNotes) {
          needles.push({ name: `one-time note nullifier (i=${note.index})`, forms: encodings(note.nullifier) });
          needles.push({ name: `one-time note hash (i=${note.index})`, forms: encodings(note.utxoHash) });
        }
        const leaks = kinds.flatMap(({ request, method }) => needles.filter((needle) => needle.forms.some((form) => request.body.includes(form))).map((needle) => `${method}: ${needle.name}`));
        const other = kinds.filter((entry) => entry.kind === "other");
        const tally = new Map<string, number>();
        for (const entry of kinds) tally.set(`${entry.kind}: ${entry.method}`, (tally.get(`${entry.kind}: ${entry.method}`) ?? 0) + 1);
        const rawRead = new Set(kinds.filter((entry) => entry.kind === "vault-tag raw read").map((entry) => (JSON.parse(entry.request.body) as { params: [string] }).params[0]));
        const missingRaw = [...vaultTagged].filter((signature) => !rawRead.has(signature));

        const registryA = await getSplAssetRegistryAddress(mintA);
        const idA = (await AssetBook.load(run.conn)).get(mintA).assetId;
        const body = (method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
        const synthetic = (method: string, params: unknown): NetworkRequest => ({ url: run.conn.endpoints.solanaRpcUrl, method: "POST", body: body(method, params), loopback: true, at: Date.now() });
        const negatives = [
          { name: "the registry record of mint A", request: synthetic("getAccountInfo", [registryA, { encoding: "base64" }]) },
          { name: "registry records filtered by mint A", request: synthetic("getProgramAccounts", [SHIELDED_POOL, { encoding: "base64", filters: [{ dataSize: 48 }, { memcmp: { offset: 8, bytes: mintA, encoding: "base58" } }] }]) },
          { name: "registry records filtered by asset id", request: synthetic("getProgramAccounts", [SHIELDED_POOL, { encoding: "base64", filters: [{ dataSize: 48 }, { memcmp: { offset: 40, bytes: base58.encode(u64le(idA)), encoding: "base58" } }] }]) },
          { name: "a raw read of a transaction outside the vault tag", request: synthetic("getTransaction", [[...listing].find((signature) => !vaultTagged.has(signature)) ?? "1".repeat(64), { encoding: "json" }]) },
        ];
        const negativeKinds = negatives.map(({ name, request }) => ({ name, kind: classifyRequests([request], context)[0]!.kind, registryRule: isRegistryRead(JSON.parse(request.body).method, JSON.parse(request.body).params) }));
        const restoredRecord = history.map((entry) => `${entry.direction}:${entry.asset}:${entry.amount}`).sort();
        await writeFile(
          join(EVIDENCE_DIR, "recovery.json"),
          json({ balances, balances2, record: [...record].sort(), history: history.map((entry) => ({ ...entry })), tally: Object.fromEntries(tally), needles: needles.length, leaks, other: other.map((entry) => entry.method), vaultTagged: vaultTagged.size, rawRead: rawRead.size, missingRaw, negatives: negativeKinds }),
        );
        run.report.section(
          "Test 8: recovery requests",
          ["| Kind | Request | Count |", "|------|---------|-------|", ...[...tally.entries()].sort().map(([entry, count]) => `| ${entry.split(": ")[0]} | \`${entry.split(": ")[1]}\` | ${count} |`), "", `Negative control: ${negativeKinds.map((entry) => `${entry.name}: ${entry.kind}`).join("; ")}.`].join("\n"),
        );
        expect(balances2.map((entry) => `${entry.asset}:${entry.amount}`)).toEqual(balances.map((entry) => `${entry.asset}:${entry.amount}`));
        expect(restoredRecord).toEqual([...record].sort());
        expect(other.map((entry) => entry.method)).toEqual([]);
        expect(leaks).toEqual([]);
        expect(missingRaw, "history read every vault-tagged transaction").toEqual([]);
        expect(negativeKinds.map((entry) => entry.kind), "negative control").toEqual(["other", "other", "other", "other"]);
        return {
          actual: `Balances per asset equal (${balances2.map((entry) => `${entry.asset === SOL ? "SOL" : "A"} ${entry.amount}`).join(", ")}); history equals the record (${restoredRecord.join(", ")}). ${log.length} requests: ${[...tally.entries()].map(([entry, count]) => `${count} × ${entry}`).join(", ")}; none other, none carries any of ${needles.length} wallet values. Raw reads covered all ${vaultTagged.size} vault-tagged transactions. Negative control: all four single-asset or outside-the-tag requests classified other.`,
          signatures: [],
          leakage: "To the RPC and indexer: that a client read the vault tag, the whole tree, every registry record and every vault-tagged transaction.",
        };
      } finally {
        await rm(cacheDir, { recursive: true, force: true });
      }
    });
  });

  it("9 · small-order components through the wallet's scan", { timeout: 1_200_000 }, async () => {
    await run.report.run("9", async () => {
      // Two recipients whose address scalars differ modulo 8.
      const recipients: { mnemonic: string; mod8: number }[] = [];
      while (recipients.length < 2) {
        const mnemonic = freshMnemonics().alice;
        const keys = await B2Keys.fromMnemonic(mnemonic);
        const material = keys.addressViewMaterial();
        try {
          const { mod8 } = (await callVaultHelper(RAW_ARTIFACTS, "onetimeMod8", { material })) as { mod8: number };
          if (recipients.every((entry) => entry.mod8 !== Number(mod8))) recipients.push({ mnemonic, mod8: Number(mod8) });
        } finally {
          material.fill(0);
          keys.destroy();
        }
      }
      const results: Record<string, unknown>[] = [];
      let timing: Record<string, unknown> = {};
      for (const [position, entry] of recipients.entries()) {
        const wallet = await open(entry.mnemonic);
        const shield = await wallet.shield({ from: run.funder.signer, asset: SOL, amount: 7_000_000n });
        const utxo = (await wallet.vaultUtxos()).find((found) => found.signature === shield.signature && found.amount === 7_000_000n)!;
        const indexed = (await run.conn.client.getShieldedTransactionsBySignature(shield.signature)).transactions[0]!.transaction;
        const slot = indexed.outputSlots.findIndex((output) => hex(new Uint8Array(output.outputContext.hash)) === hex(utxo.utxoHash));
        const frame = decodeOutputData(indexed.outputSlots[slot]!.payload);
        const ciphertext = frame.body.slice(33);
        const keys = await B2Keys.fromMnemonic(entry.mnemonic);
        const material = keys.addressViewMaterial();
        const address = await wallet.addressKey();
        try {
          const real = { r: utxo.r, key: utxo.onetimeKey, txViewingPk: indexed.txViewingPublicKey!.toBytes(), salt: indexed.salt!, slot, ciphertext };
          const scanned = (await callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "scan", { keys: [{ kind: "material", secret: material }], outputs: [real] })) as { matches: { plaintext: Uint8Array }[] };
          const plaintext = new Uint8Array(scanned.matches[0]!.plaintext);
          const cases = (await callVaultHelper(RAW_ARTIFACTS, "onetimeCases", { base: address.viewingPublicKey, plaintext, salt: indexed.salt!, slot })) as Record<"r" | "txPublished" | "txHonest", { r: Uint8Array; key: Uint8Array; txViewingPk: Uint8Array; ciphertext: Uint8Array }[]> & { honest: { r: Uint8Array } };
          const accepts = async (crafted: { r: Uint8Array; key: Uint8Array; txViewingPk: Uint8Array; ciphertext: Uint8Array }) => {
            const scan = await scanVaultOutputs({
              conn: run.conn,
              config: DEFAULT_VAULT_CONFIG,
              keys: { keypair: (at) => keys.receiveKeypair(at), claim: async () => address.claim, address: { material, claim: address.claim } },
              outputs: [{ signature: shield.signature, slotIndex: slot, r: new Uint8Array(crafted.r), key: new Uint8Array(crafted.key), txViewingPk: new Uint8Array(crafted.txViewingPk), salt: indexed.salt!, ciphertext: new Uint8Array(crafted.ciphertext), utxoHash: utxo.utxoHash as never, leafIndex: utxo.leafIndex }],
              indices: [],
              withAddress: true,
              cache: createVaultScanCache(),
            });
            return scan.utxos.length === 1 && scan.utxos[0]!.amount === 7_000_000n ? "accept" : "reject";
          };
          const pattern: Record<string, string[]> = { r: [], txPublished: [], txHonest: [] };
          for (const kind of ["r", "txPublished", "txHonest"] as const) for (const crafted of cases[kind]) pattern[kind]!.push(await accepts(crafted));
          const shared = (await callVaultHelper(RAW_ARTIFACTS, "onetimeShared", { key: { kind: "material", secret: material }, outputs: [...cases.r, ...cases.txPublished].map((crafted) => ({ r: crafted.r, key: crafted.key, txViewingPk: crafted.txViewingPk })) })) as { results: { rShared: Uint8Array | null; recognized: boolean; txShared: Uint8Array | null }[] };
          const rShared = new Set(shared.results.slice(0, 8).map((result) => (result.rShared ? hex(new Uint8Array(result.rShared)) : "none")));
          const txShared = new Set(shared.results.slice(8).map((result) => (result.txShared ? hex(new Uint8Array(result.txShared)) : "none")));
          results.push({ recipient: position + 1, mod8: entry.mod8, pattern, rSharedDistinct: rShared.size, txSharedDistinct: txShared.size, sharedNone: [...rShared, ...txShared].includes("none") });
          if (position === 0) {
            const batch = (await callVaultHelper(RAW_ARTIFACTS, "onetimeBatch", { base: address.viewingPublicKey, plaintext, salt: indexed.salt!, mine: 100, others: 900 })) as { outputs: { r: Uint8Array; key: Uint8Array; txViewingPk: Uint8Array; salt: Uint8Array; slot: number | bigint; ciphertext: Uint8Array; mine: boolean }[] };
            const outputs = batch.outputs.map(({ mine: _mine, ...output }) => ({ ...output, slot: Number(output.slot) }));
            const timed = async (variant: "current" | "uncleared") => {
              const samples: { matches: number; elapsedMs: number }[] = [];
              for (let attempt = 0; attempt < 3; attempt++) samples.push((await callVaultHelper(RAW_ARTIFACTS, "scanTimed", { variant, keys: [{ kind: "material", secret: material }], outputs })) as { matches: number; elapsedMs: number });
              return samples.map((sample) => ({ matches: Number(sample.matches), elapsedMs: sample.elapsedMs }));
            };
            timing = { outputs: outputs.length, mine: batch.outputs.filter((output) => output.mine).length, before: await timed("uncleared"), after: await timed("current") };
          }
        } finally {
          material.fill(0);
          keys.destroy();
        }
      }
      await writeFile(join(EVIDENCE_DIR, "small-order.json"), json({ recipients: results, timing }));
      const [first, second] = results as { pattern: Record<string, string[]>; rSharedDistinct: number; txSharedDistinct: number; sharedNone: boolean; mod8: number }[];
      const median = (samples: { elapsedMs: number }[]) => [...samples].sort((a, b) => a.elapsedMs - b.elapsedMs)[1]!.elapsedMs;
      const before = timing["before"] as { matches: number; elapsedMs: number }[];
      const after = timing["after"] as { matches: number; elapsedMs: number }[];
      const patternText = (pattern: Record<string, string[]>) => `(i) ${pattern["r"]!.join(",")}; (ii) ${pattern["txPublished"]!.join(",")}; (iii) ${pattern["txHonest"]!.join(",")}`;
      expect(JSON.stringify(first!.pattern), "identical accept pattern for both recipients").toBe(JSON.stringify(second!.pattern));
      for (const result of [first!, second!]) {
        expect(result.sharedNone, "every case has both shared secrets").toBe(false);
        expect(result.rSharedDistinct, "(i) one shared secret across the 8 points").toBe(1);
        expect(result.txSharedDistinct, "(ii) one shared secret across the 8 points").toBe(1);
      }
      expect(before.every((sample) => sample.matches === 100) && after.every((sample) => sample.matches === 100), "both scans find the key's 100 outputs").toBe(true);
      return {
        actual:
          `Recipients with scalars ≡ ${first!.mod8} and ≡ ${second!.mod8} (mod 8), each with a real shielded output, then 24 crafted variants through \`scanVaultOutputs\` (helper scan, decryption, commitment and claim check). Pattern, the same for both: ${patternText(first!.pattern)}. ` +
          `Shared secrets: 1 distinct value across the 8 points in (i) and 1 in (ii), for both. Scan of 1,000 outputs (100 the key's), scan loop only, median of 3: before (the previous multiply) ${median(before).toFixed(1)} ms, after ${median(after).toFixed(1)} ms; both found 100.`,
        signatures: [],
        leakage: "None: the crafted outputs never touch the chain.",
      };
    });
  });

  it("10 · the wallet facade", { timeout: 2_400_000 }, async () => {
    await run.report.run("10", async () => {
      const m = freshMnemonics();
      const [fay, gus] = [await open(m.alice), await open(m.bob)];
      const [fayAddress, gusAddress] = [await fay.address(), await gus.address()];
      expect(fayAddress.startsWith("b2:")).toBe(true);
      const mintA = run.tokens.mintA.address;
      const holderAta = await getAssociatedTokenAddress(run.holder.address, mintA, TOKEN_PROGRAM);
      const record: { direction: string; asset: AssetName; amount: bigint; counterparty?: string }[] = [];
      for (const amount of [20_000_000n, 6_000_000n]) {
        await fay.shield({ from: run.funder.signer, asset: SOL, amount });
        record.push({ direction: "shield", asset: SOL, amount, counterparty: run.funder.address });
      }
      for (const amount of [100_000n, 40_000n]) {
        await fay.shield({ from: run.holder, asset: mintA, amount });
        record.push({ direction: "shield", asset: mintA, amount, counterparty: holderAta });
      }
      const outsider = await countingSigner();
      await airdrop(run.conn, outsider.address, LAMPORTS);
      const book = await AssetBook.load(run.conn);
      const thirdParty = await prepareVaultShield({ conn: run.conn, config: DEFAULT_VAULT_CONFIG, sponsor: run.sponsor.signer, source: outsider.signer, assets: book.registry, asset: await checkMint(run.conn, book, SOL), from: outsider.address, amount: 3_000_000n, request: decodeVaultPayee(fayAddress), forbidden: [] });
      await sendPreparedVault(run.conn, thirdParty);
      record.push({ direction: "shield", asset: SOL, amount: 3_000_000n, counterparty: outsider.address });
      const balances = await fay.balances();
      expect(balances.find((entry) => entry.asset === SOL)?.amount).toBe(29_000_000n);
      expect(balances.find((entry) => entry.asset === mintA)?.amount).toBe(140_000n);
      await fay.send({ to: gusAddress, asset: SOL, amount: 2_000_000n });
      record.push({ direction: "sent", asset: SOL, amount: 2_000_000n });
      await fay.send({ to: gusAddress, asset: mintA, amount: 5_000n });
      record.push({ direction: "sent", asset: mintA, amount: 5_000n });
      await gus.send({ to: fayAddress, asset: SOL, amount: 1_500_000n });
      record.push({ direction: "received", asset: SOL, amount: 1_500_000n });
      await gus.send({ to: fayAddress, asset: mintA, amount: 2_000n });
      record.push({ direction: "received", asset: mintA, amount: 2_000n });
      const payee = await generateKeyPairSigner();
      await fay.unshield({ to: payee.address, asset: SOL, amount: 1_000_000n });
      record.push({ direction: "unshield", asset: SOL, amount: 1_000_000n, counterparty: payee.address });
      await fay.unshield({ to: payee.address, asset: mintA, amount: 3_000n });
      record.push({ direction: "unshield", asset: mintA, amount: 3_000n, counterparty: await getAssociatedTokenAddress(payee.address, mintA, TOKEN_PROGRAM) });
      const useUnshield = await refusal(fay.send({ to: payee.address, asset: SOL, amount: 1n }), run.recorder.roles);
      expect(useUnshield.code).toBe("USE_UNSHIELD");

      fay.destroy();
      const restored = await open(m.alice);
      await restored.recover();
      const history: HistoryEntry[] = await restored.history();
      const key = (entry: { direction: string; asset: AssetName; amount: bigint; counterparty?: string }) => `${entry.direction}|${entry.asset === SOL ? "SOL" : "A"}|${entry.amount}|${entry.counterparty ?? "-"}`;
      await writeFile(join(EVIDENCE_DIR, "facade.json"), json({ record, history: history.map((entry) => ({ ...entry })) }));
      expect(history.length).toBeGreaterThanOrEqual(10);
      expect(new Set(history.map((entry) => entry.direction))).toEqual(new Set(["shield", "sent", "received", "unshield"]));
      expect(history.map(key).sort()).toEqual(record.map(key).sort());
      return {
        actual: `address() gives a b2: address; balances SOL 29000000 and A 140000 after the shields (one by an outside account); USE_UNSHIELD on a send to a Solana address. After recovery, ${history.length} history entries equal the record: ${history.map(key).join("; ")}.`,
        signatures: [],
        leakage: "History holds only the wallet's own outputs and spends; a send's recipient is not recovered.",
      };
    });
  });

  it("11 · costs (evidence)", { timeout: 120_000 }, async () => {
    await run.report.run("11", async () => {
      const tree = (await run.conn.client.solanaRpc.getAccountInfo(run.conn.client.tree, { encoding: "base64" }).send()).value!;
      const fees = decodeTreeFees(new Uint8Array(Buffer.from(tree.data[0], "base64")));
      const perNullifier = Number(fees.fees.feePerNullifier);
      const rows = run.costs;
      const groups = new Map<string, CostRow[]>();
      for (const row of rows) groups.set(`${row.asset}|${row.operation}`, [...(groups.get(`${row.asset}|${row.operation}`) ?? []), row]);
      const range = (values: readonly (number | null)[], what = "") => {
        const present = values.filter((value): value is number => value !== null);
        if (present.length < values.length && what) run.notMeasured.push(`${what}: ${values.length - present.length} of ${values.length} transactions`);
        if (present.length === 0) return "not measured";
        const [low, high] = [Math.min(...present), Math.max(...present)];
        return low === high ? String(Math.round(low)) : `${Math.round(low)}–${Math.round(high)}`;
      };
      const matches = rows.filter((row) => row.pool_fee_lamports === perNullifier * row.nullifiers).length;
      const once = rows.filter((row) => row.pool_fee_lamports === perNullifier).length;
      const table = [...groups.entries()].map(([name, group]) => {
        const [asset, operation] = name.split("|");
        return `| ${asset} | ${operation} | ${group.length} | ${range(group.map((row) => row.size_bytes))} | ${range(group.map((row) => row.compute_units), `test 11 compute units, ${name}`)} | ${range(group.map((row) => row.program_proof_ms), `test 11 program proof time, ${name}`)} | ${range(group.map((row) => row.privacy_proof_ms), `test 11 privacy proof time, ${name}`)} | ${range(group.map((row) => row.tx_fee_lamports))} | ${range(group.map((row) => row.pool_fee_lamports))} | ${range(group.map((row) => row.rent_lamports))} | ${range(group.map((row) => row.sponsor_paid_lamports))} |`;
      });
      await writeFile(join(EVIDENCE_DIR, "pool-fees.json"), json({ tree: run.conn.client.tree, schedule: fees }));
      run.report.section(
        "Test 11: costs",
        [
          `The tree account's fee schedule: \`feePerNullifier\` ${fees.fees.feePerNullifier} lamports, \`appendReimbursement\` ${fees.fees.appendReimbursement}, \`closeReimbursement\` ${fees.fees.closeReimbursement}. The pool fee column is the sponsor's lamports minus the transaction fee and rent. It equals \`feePerNullifier\` × nullifiers in ${matches} of ${rows.length} transactions, and \`feePerNullifier\` once, whatever the number of nullifiers, in ${once} of ${rows.length}: ${rows.filter((row) => row.nullifiers > 1).length} transactions publish 2 nullifiers and paid ${[...new Set(rows.filter((row) => row.nullifiers > 1).map((row) => row.pool_fee_lamports))].join("/") || "—"} lamports.`,
          "",
          "| Asset | Operation | n | Size (bytes) | Compute units | Program proof (ms) | Privacy proof (ms) | Transaction fee (lamports) | Pool fee (lamports) | Rent (lamports) | Sponsor paid (lamports) |",
          "|-------|-----------|---|--------------|---------------|--------------------|--------------------|----------------------------|---------------------|-----------------|-------------------------|",
          ...table,
        ].join("\n"),
      );
      expect(rows.length).toBeGreaterThan(0);
      return {
        actual: `${rows.length} transactions in [\`costs.json\`](evidence/m6/costs.json) (units in every field name), grouped in the table under "Test 11: costs". Pool fee = \`feePerNullifier\` (${perNullifier}) once per transaction in ${once}/${rows.length}; × nullifiers in ${matches}/${rows.length}.`,
        signatures: [],
        leakage: "Public: size, compute units, fees and rent of each transaction.",
      };
    });
  });

  it("12 · mainnet facts (evidence)", { timeout: 60_000 }, async () => {
    await run.report.run("12", async () => {
      const source = join(ROOT, "evidence", "m6", "mainnet-facts.json");
      const target = join(EVIDENCE_DIR, "mainnet-facts.json");
      await copyFile(source, target);
      const facts = JSON.parse(await readFile(target, "utf8")) as {
        queriedAt: string;
        protocolConfig: Record<string, unknown>;
        assetCounter: { nextId: string };
        usdc: { registry: { assetId: string } | null; interface: string; interfaceExists: boolean; interfaceTokenBalance: { uiAmountString: string } | null };
        upgradeAuthority: { upgradeAuthority: string; lastDeploySlot: number };
        failures: readonly string[];
      };
      const config = facts.protocolConfig;
      return {
        actual: `Recorded ${facts.queriedAt}, unchanged: tree creation permissionless ${config["treeCreationIsPermissionless"]}, ring activation ${config["ringActivationIsPermissionless"]}, SPL interface creation ${config["splInterfaceCreationIsPermissionless"]}; authority ${config["authority"]}, forester ${config["foresterAuthority"]}; next asset id ${facts.assetCounter.nextId}; USDC registry entry ${facts.usdc.registry ? `asset id ${facts.usdc.registry.assetId}` : "none"}, SPL interface ${facts.usdc.interfaceExists ? facts.usdc.interface : "none"} holding ${facts.usdc.interfaceTokenBalance?.uiAmountString ?? "?"} USDC; upgrade authority ${facts.upgradeAuthority.upgradeAuthority}, last deploy slot ${facts.upgradeAuthority.lastDeploySlot}; failures: ${facts.failures.length === 0 ? "none" : facts.failures.join("; ")}.`,
        signatures: [],
        leakage: "None: read-only, recorded earlier.",
      };
    });
  });
});
