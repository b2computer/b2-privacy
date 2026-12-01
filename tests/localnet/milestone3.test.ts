import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccountRole, generateKeyPairSigner, getAddressEncoder, type Address, type Instruction, type Signature } from "@solana/kit";
import { bytes32 } from "@heliuslabs/spr/keypair";
import { ProgramOwner } from "@heliuslabs/spr/program";
import { outputBlindingSeed, transactOutputBlinding } from "@heliuslabs/spr/transaction";
import {
  FileStateStore,
  VAULT_GAP_LIMIT,
  VAULT_PROGRAM_ID,
  B2Keys,
  B2Wallet,
  connect,
  endpointsFromEnv,
  sendPreparedVault,
  sendVaultInstruction,
  vaultAuthority,
  vaultPda,
  vaultTransferInstruction,
  type DepositorView,
  type FoundVaultUtxo,
  type NetworkRequest,
  type PreparedVaultTransaction,
  type VaultBuilt,
  type WalletRecovery,
  type B2Connection,
} from "b2-core";
import { countingSigner, freshMnemonics, type CountingSigner, type RunMnemonics } from "../helpers/actors.js";
import { airdrop, depositToMain } from "../helpers/chain.js";
import { EvidenceRecorder, rawBytes, type Evidence } from "../helpers/evidence.js";
import { refusal, sanitize, vaultErrorName, type Refusal } from "../helpers/refusal.js";
import { Blocked, Report, type SignatureRef } from "../helpers/report.js";
import { observeVaultSpend, type SpendObservation } from "../helpers/vault-observer.js";

const execFileAsync = promisify(execFile);
const ROOT = new URL("../..", import.meta.url).pathname;
const VAULT_DIR = join(ROOT, "programs", "vault");
const EVIDENCE_DIR = join(ROOT, "evidence", "m3");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const SHIELDED_POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

const SOL = 1_000_000_000n;
const MILLI = 1_000_000n;
/** Accounts the vault program takes before the privacy program's: the sponsor (transfer, release) or the depositor (deposit). */
const OWN_ACCOUNTS = 1;
const SPP_OFFSETS = { payer: 0, outputTree: 1, program: 2, system: 3, inputTree: 4 } as const;
const UNIFORMITY_COUNT = 10;

const addressEncoder = getAddressEncoder();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const sol = (lamports: bigint): string => `${Number(lamports) / Number(SOL)} SOL`;

type Actor = "alice" | "bob" | "carol" | "dave" | "erin" | "frank";
const ACTORS: readonly Actor[] = ["alice", "bob", "carol", "dave", "erin", "frank"];
type OpKind = "deposit" | "transfer" | "release" | "spend";

/** Ground truth the test keeps itself, from the amounts it asked for. */
class Ledger {
  readonly vault = new Map<Actor, Map<number, { amount: bigint; spent: boolean }>>();
  readonly oneTime = new Map<Actor, Map<number, bigint>>();

  #vaultOf(actor: Actor) {
    let entries = this.vault.get(actor);
    if (!entries) this.vault.set(actor, (entries = new Map()));
    return entries;
  }

  #oneTimeOf(actor: Actor) {
    let entries = this.oneTime.get(actor);
    if (!entries) this.oneTime.set(actor, (entries = new Map()));
    return entries;
  }

  vaultOut(actor: Actor, index: number, amount: bigint): void {
    if (this.#vaultOf(actor).has(index)) throw new Error(`ledger: ${actor} index ${index} already holds a vault UTXO`);
    this.#vaultOf(actor).set(index, { amount, spent: false });
  }

  spendVault(actor: Actor, index: number): bigint {
    const entry = this.#vaultOf(actor).get(index);
    if (!entry || entry.spent) throw new Error(`ledger: ${actor} has no unspent vault UTXO at ${index}`);
    entry.spent = true;
    return entry.amount;
  }

  oneTimeIn(actor: Actor, index: number, amount: bigint): void {
    this.#oneTimeOf(actor).set(index, (this.#oneTimeOf(actor).get(index) ?? 0n) + amount);
  }

  oneTimeOut(actor: Actor, index: number): void {
    this.#oneTimeOf(actor).set(index, 0n);
  }

  unspent(actor: Actor): [number, bigint][] {
    return [...this.#vaultOf(actor).entries()].filter(([, entry]) => !entry.spent).map(([index, entry]): [number, bigint] => [index, entry.amount]).sort((a, b) => a[0] - b[0]);
  }

  spent(actor: Actor): number[] {
    return [...this.#vaultOf(actor).entries()].filter(([, entry]) => entry.spent).map(([index]) => index).sort((a, b) => a - b);
  }

  vaultBalance(actor: Actor): bigint {
    return this.unspent(actor).reduce((sum, [, amount]) => sum + amount, 0n);
  }

  oneTimeBalances(actor: Actor): [number, bigint][] {
    return [...this.#oneTimeOf(actor).entries()].filter(([, amount]) => amount > 0n).sort((a, b) => a[0] - b[0]);
  }
}

interface Op {
  readonly test: string;
  readonly kind: OpKind;
  readonly label: string;
  readonly evidence: Evidence;
  readonly built: VaultBuilt | undefined;
  /** For transfers and releases: the uniformity subgroup. */
  readonly group: string | undefined;
}

interface Run {
  conn: B2Connection;
  requests: NetworkRequest[];
  sponsor: CountingSigner;
  m: RunMnemonics;
  recorder: EvidenceRecorder;
  report: Report;
  wallets: B2Wallet[];
  tempDirs: string[];
  stores: Map<B2Wallet, FileStateStore>;
  live: Partial<Record<Actor, B2Wallet>>;
  ledger: Ledger;
  ops: Op[];
  vaultTag: Address;
  vaultBump: number;
  t2?: { bobRequestIndex: number };
  t3?: { carolRequest: string };
  t5?: { payoutIndex: number };
}

let run: Run;

async function open(actor: Actor, options: { fresh?: boolean } = {}): Promise<B2Wallet> {
  let store: FileStateStore | undefined;
  let connection = run.conn;
  if (options.fresh) {
    const dir = await mkdtemp(join(tmpdir(), `b2-m3-${actor}-`));
    run.tempDirs.push(dir);
    store = new FileStateStore(dir);
    connection = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => run.requests.push(entry) });
  }
  const wallet = await B2Wallet.open({ mnemonic: run.m[actor], connection, sponsor: run.sponsor.signer, ...(store ? { store } : {}) });
  run.wallets.push(wallet);
  if (store) run.stores.set(wallet, store);
  run.recorder.annotate(wallet.mainAddress, `${actor} main (i=0)`);
  return wallet;
}

async function live(actor: Actor): Promise<B2Wallet> {
  return (run.live[actor] ??= await open(actor));
}

async function fund(actor: Actor, shielded: bigint): Promise<void> {
  const wallet = await live(actor);
  await capture((await airdrop(run.conn, wallet.mainAddress, shielded + 2n * SOL)).signature, "0", `airdrop-${actor}-main`);
  await capture((await depositToMain(run.conn, run.m[actor], shielded)).signature, "0", `${actor}-deposit-to-pool`);
  await wallet.sync([0]);
}

async function capture(signature: Signature | string, test: string, label: string): Promise<Evidence> {
  return run.recorder.capture(signature as Signature, test, label);
}

function annotateIndex(actor: Actor, wallet: B2Wallet, index: number, what: string): void {
  run.recorder.annotate(wallet.receiveAddress(index), `${actor} one-time (i=${index}, ${what})`);
}

async function record(test: string, kind: OpKind, label: string, sent: { signature: Signature; built?: unknown }, group?: string): Promise<Evidence> {
  const evidence = await capture(sent.signature, test, label);
  expect(evidence.err, label).toBeNull();
  run.ops.push({ test, kind, label, evidence, built: kind === "spend" ? undefined : (sent.built as VaultBuilt | undefined), group });
  return evidence;
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

function ownerTags(entry: Evidence): string[] {
  return entry.shielded.flatMap((event) => event.outputs.map((output) => output.ownerTag));
}

function role(address: string): string {
  return run.recorder.roles.get(address) ?? address.slice(0, 6);
}

function leakOf(entry: Evidence): string {
  return (
    `${entry.label}: fee payer ${role(entry.feePayer)}; signers ${entry.signers.map(role).join(", ")}; ` +
    `owner tags [${ownerTags(entry).map(role).join(", ") || "none"}]`
  );
}

interface TransferResult {
  readonly inputs: readonly FoundVaultUtxo[];
  readonly change: Readonly<{ index: number; amount: bigint }>;
}

/** Books a landed transfer in the ledger and checks the change the wallet computed. */
function bookTransfer(from: Actor, sent: TransferResult, to: Actor, toIndex: number, amount: bigint): void {
  const spent = sent.inputs.reduce((sum, input) => sum + run.ledger.spendVault(from, input.index), 0n);
  run.ledger.vaultOut(to, toIndex, amount);
  run.ledger.vaultOut(from, sent.change.index, spent - amount);
  expect(sent.change.amount, "change = inputs - payment").toBe(spent - amount);
}

function bookRelease(actor: Actor, input: FoundVaultUtxo, sent: { payout: { index: number; amount: bigint }; change: { index: number; amount: bigint } }, amount: bigint): void {
  const held = run.ledger.spendVault(actor, input.index);
  run.ledger.oneTimeIn(actor, sent.payout.index, amount);
  run.ledger.vaultOut(actor, sent.change.index, held - amount);
  expect(sent.payout.amount).toBe(amount);
  expect(sent.change.amount, "change = input - payout").toBe(held - amount);
}

const unspentOf = (recovery: WalletRecovery): [number, bigint][] =>
  recovery.vault.filter((utxo) => !utxo.spent).map((utxo): [number, bigint] => [utxo.index, utxo.amount]).sort((a, b) => a[0] - b[0]);
const spentOf = (recovery: WalletRecovery): number[] => recovery.vault.filter((utxo) => utxo.spent).map((utxo) => utxo.index).sort((a, b) => a - b);
const oneTimeOf = (recovery: WalletRecovery): [number, bigint][] => [...recovery.oneTime.entries()].filter(([, amount]) => amount > 0n).sort((a, b) => a[0] - b[0]);
const pairs = (entries: readonly [number, bigint][]): string => entries.map(([index, amount]) => `i=${index}: ${sol(amount)}`).join(", ") || "none";

function randomSecret(): Uint8Array {
  const secret = new Uint8Array(32);
  crypto.getRandomValues(secret.subarray(1));
  return secret;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

/** Tampering with a prepared vault instruction after proving. */
function replaceAccount(instruction: Instruction, position: number, address: Address, roleOverride?: AccountRole): Instruction {
  const accounts = [...(instruction.accounts ?? [])];
  const original = accounts[position];
  if (!original) throw new Error(`no account at ${position}`);
  accounts[position] = { address, role: roleOverride ?? (original.role === AccountRole.WRITABLE_SIGNER ? AccountRole.WRITABLE : original.role === AccountRole.READONLY_SIGNER ? AccountRole.READONLY : original.role) };
  return { ...instruction, accounts };
}

function withData(instruction: Instruction, position: number, value: number): Instruction {
  const data = new Uint8Array(instruction.data ?? []);
  data[position] = value;
  return { ...instruction, data };
}

async function run9Shape(entry: Evidence, built: VaultBuilt | undefined) {
  const vaultInstruction = entry.instructions.find((instruction) => instruction.programId === VAULT_PROGRAM_ID);
  const roleClass = (address: string) =>
    address === run.sponsor.address
      ? "sponsor"
      : address === run.vaultTag
        ? "vault PDA"
        : address === SHIELDED_POOL
          ? "pool"
          : address === run.conn.client.tree
            ? "tree"
            : address === SYSTEM_PROGRAM
              ? "system"
              : address === VAULT_PROGRAM_ID
                ? "vault program"
                : "other";
  const outputs = entry.shielded.flatMap((event) => event.outputs);
  const known = new Map<string, string>([
    [VAULT_PROGRAM_ID, "<vault>"],
    [SHIELDED_POOL, "<pool>"],
    [SYSTEM_PROGRAM, "<system>"],
  ]);
  const template = entry.logs
    .map((line) => line.replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, (token) => known.get(token) ?? "<address>").replace(/\d+/g, "#"))
    .join("\n");
  return {
    txBytes: String(entry.transactionSize),
    instructionData: String(vaultInstruction?.dataLength ?? 0),
    accounts: (vaultInstruction?.accounts ?? []).map(roleClass).join(","),
    signers: entry.signers.map(roleClass).join(","),
    circuit: built ? `${built.vaultCircuit} / SPP ${built.circuit.kind} ${built.circuit.inputs}x${built.circuit.outputs}` : "?",
    nullifiers: String(entry.shielded.reduce((count, event) => count + event.nullifiers.length, 0)),
    payloads: outputs.map((output) => output.payloadLength).join(","),
    ownerTags: outputs.map((output) => (output.ownerTag === run.vaultTag ? "vault" : "other")).join(","),
    logs: createHash("sha256").update(template).digest("hex").slice(0, 12),
    logLines: String(entry.logs.length),
  };
}

type Shape = Awaited<ReturnType<typeof run9Shape>>;
const SHAPE_KEYS: readonly (keyof Shape)[] = ["txBytes", "instructionData", "accounts", "signers", "circuit", "nullifiers", "payloads", "ownerTags", "logs", "logLines"];

async function cargo(args: readonly string[], options: { env?: Record<string, string>; timeout?: number } = {}): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("cargo", args, {
      cwd: VAULT_DIR,
      env: { ...process.env, ...options.env },
      maxBuffer: 64 * 1024 * 1024,
      timeout: options.timeout ?? 1_800_000,
    });
    return { ok: true, output: `${stdout}\n${stderr}` };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: `${failure.stdout ?? ""}\n${failure.stderr ?? ""}\n${failure.message ?? ""}` };
  }
}

function firstCompileError(output: string): string {
  const line = output.split("\n").find((entry) => entry.startsWith("error"));
  return sanitize(line ?? output.trim().split("\n").at(-1) ?? "").slice(0, 220);
}

describe("b2-core milestone 3 on localnet: transfers inside the vault, partial release, production rules", () => {
  beforeAll(async () => {
    const requests: NetworkRequest[] = [];
    const conn = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => requests.push(entry) });
    const recorder = new EvidenceRecorder(conn, EVIDENCE_DIR);
    await recorder.reset();
    const report = new Report({ evidenceLink: "evidence/m3", heading: "###" });
    const vault = await vaultAuthority(VAULT_PROGRAM_ID);
    const { bump: vaultBump } = await vaultPda(VAULT_PROGRAM_ID);
    run = {
      conn,
      requests,
      sponsor: await countingSigner(),
      m: freshMnemonics(),
      recorder,
      report,
      wallets: [],
      tempDirs: [],
      stores: new Map(),
      live: {},
      ledger: new Ledger(),
      ops: [],
      vaultTag: vault.pda,
      vaultBump,
    };

    report.plan("1", "Regression", "Every milestone 1 and milestone 2 test passes in the same run, with the milestone 2 release tests updated to the two-output release.");
    report.plan("2", "Payment inside the vault", "Alice deposits 1 SOL and pays Bob 0.3 by `transfer`. Fresh mnemonic-only clients find Bob's 0.3 and Alice's 0.7 change. Bob releases 0.1 to a one-time address, keeps 0.2 in the vault, and spends the 0.1 onward.");
    report.plan("3", "Merge", "Bob holds vault UTXOs of 0.2 and 0.3 and pays Carol 0.45 in one two-input transfer; his change is 0.05.");
    report.plan("4", "No addresses", "Every `transfer` has one signature, the sponsor's; its raw bytes contain no participant's main address, one-time address, signing key, nullifier key or owner hash. Every vault output shows a fresh one-time viewing key, never a participant's own; no viewing key of i ≥ 1 and no one-time key appears in more than one output.");
    report.plan("5", "Depositor blindness", "Alice deposits to Bob's request; Bob transfers to himself, then releases. A script with Alice's private view identifies the transfer that spent her deposit and cannot single out the release. STOP if Alice can compute the nullifier of Bob's new output.");
    report.plan("6", "Rejections", "Refused: wrong secret on either input; outputs exceeding inputs by one lamport; the same UTXO as both inputs; a UTXO not owned by the vault; outputs changed after proving; a second spend; and one case for each account check (wrong privacy program ID, wrong tree, wrong vault bump, unexpected signer, extra account).");
    report.plan("7", "Recovery", "With all client state deleted, the mnemonic alone recovers the exact vault and one-time balances of Alice, Bob and Carol.");
    report.plan("8", "Build rules", "A build with no key feature fails to compile; `mainnet` with `test-keys` fails to compile; a fuzz run over both parsers finds no panic.");
    report.plan("9", "Uniformity (evidence)", "Ten each of: transfer with a positive payment, transfer with a zero payment, partial release, full release. Within transfers and within releases: bytes, accounts, signers, circuit, payload sizes and logs compared; compute units min/median/max per group.");
    report.plan("10", "Linkage (evidence)", "With at least ten vault UTXOs created by deposits and transfers, the public candidate set for one transfer and one release, and why any UTXO is excluded.");
    report.plan("11", "Costs and reproducibility (evidence)", "Bytes, compute units and proof times per instruction; the program built twice and the hashes compared.");

    await capture((await airdrop(conn, run.sponsor.address, 100n * SOL)).signature, "0", "airdrop-sponsor");
    recorder.annotate(run.sponsor.address, "sponsor");
    recorder.annotate(vault.pda, "vault PDA");
    recorder.annotate(VAULT_PROGRAM_ID, "vault program");
    recorder.annotate(SHIELDED_POOL, "shielded pool");
    recorder.annotate(SYSTEM_PROGRAM, "System Program");
    recorder.annotate(conn.client.tree, "pool tree account");
  });

  afterAll(async () => {
    for (const wallet of run.wallets) wallet.destroy();
    for (const dir of run.tempDirs) await rm(dir, { recursive: true, force: true });
    await run.recorder.writeLegend();
    const rows = run.report.rows;
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const blocked = rows.filter((row) => row.status === "blocked" && /STOP/.test(row.actual));
    const header = [
      "## Milestone 3 · transfers inside the vault, partial release, production rules",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5", "6", "7", "8"])}; evidence tests ${statusOf(["9", "10", "11"])}. ` +
        (blocked.length > 0 ? `STOP condition hit in test ${blocked.map((row) => row.id).join(", ")}.` : "No STOP condition was hit."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only; ${run.requests.length} requests from the TypeScript clients, ` +
        `${run.requests.filter((entry) => !entry.loopback).length} non-loopback. Evidence: ${run.recorder.entries.length} transaction files in ` +
        "[`evidence/m3/`](evidence/m3/), with [`uniformity.json`](evidence/m3/uniformity.json), [`linkage.json`](evidence/m3/linkage.json), " +
        "[`build.json`](evidence/m3/build.json) and the legend [`legend.json`](evidence/m3/legend.json). " +
        "Threat model: [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md); open production gates: [`docs/PRODUCTION_GATES.md`](docs/PRODUCTION_GATES.md).",
    ].join("\n");
    run.report.environment("Vault program", `${VAULT_PROGRAM_ID}; vault PDA seeds [b"vault"] = ${run.vaultTag}, bump ${run.vaultBump}`);
    run.report.environment("Instructions", "deposit (tag 0), release (tag 1: payout + change), transfer (tag 2: payment + change; circuits transfer1 and transfer2)");
    run.report.environment("Keys", "`--features test-keys` (`zolana zk compile --test`: insecure, fixed public seed); `ceremony-keys` is an open gate");
    run.report.environment("Crates", "spr-* 0.10.0, spr-hasher 0.8.0, xark 0.3.1 (crates.io); Rust 1.98.1; platform tools v1.54");
    run.report.environment("TypeScript", "@heliuslabs/spr 0.9.0-alpha; program builder and Xark prover in `vault-prover` (native)");
    for (const note of NOTES) run.report.note(note);
    await run.report.write(SECTION_PATH, header);
  });

  it("1 · regression: milestone 1 and 2 pass in this run", { timeout: 120_000 }, async () => {
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run the suite through vitest's global setup");
      const sections = [
        { milestone: "1", file: join(ROOT, "evidence", "m1", "report-section.md") },
        { milestone: "2", file: join(ROOT, "evidence", "m2", "report-section.md") },
      ];
      const results: string[] = [];
      for (const section of sections) {
        const written = (await stat(section.file)).mtimeMs;
        if (written < started) throw new Error(`milestone ${section.milestone} did not run before milestone 3 in this process; run \`pnpm test:local\``);
        const text = await readFile(section.file, "utf8");
        const statuses = [...text.matchAll(/^\| (\d+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${section.milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) expect(entry.status, `milestone ${section.milestone} test ${entry.id}`).toBe("pass");
        results.push(`milestone ${section.milestone}: ${statuses.length}/${statuses.length} pass (${statuses.map((entry) => entry.id).join(", ")})`);
      }
      // Milestone 2's Rust end-to-end test (tests/vault/rust.test.ts) writes this file only when it passes.
      const rustResult = join(VAULT_DIR, "target", "results", "vault-rust.json");
      const rustWritten = await stat(rustResult).then((entry) => entry.mtimeMs, () => 0);
      if (rustWritten < started) throw new Error("milestone 2's Rust end-to-end deposit/release did not pass in this run");
      const rust = JSON.parse(await readFile(rustResult, "utf8")) as { amount: number; payout: number };
      results.push(`milestone 2 Rust end-to-end: deposit ${rust.amount}, partial release ${rust.payout} with the rest found as vault change`);
      return {
        actual: `${results.join("; ")}. Milestone 2's release tests now build the two-output release (payout + change); its observer counts every vault-tagged output as a vault UTXO.`,
        signatures: [],
        leakage: "As recorded in the milestone 1 and 2 sections.",
      };
    });
  });

  it("2 · payment inside the vault", { timeout: 1_200_000 }, async () => {
    await run.report.run("2", async () => {
      const { ledger } = run;
      const alice = await live("alice");
      await fund("alice", 6n * SOL);
      const aliceSelf = await alice.issueVaultRequest();
      annotateIndex("alice", alice, aliceSelf.index, "own vault request");
      const deposit = await alice.vaultDeposit(aliceSelf.request, SOL);
      const depositEvidence = await record("2", "deposit", "alice-deposits-1-sol-to-own-vault-request", deposit);
      ledger.vaultOut("alice", aliceSelf.index, SOL);

      const bob = await live("bob");
      const bobRequest = await bob.issueVaultRequest();
      annotateIndex("bob", bob, bobRequest.index, "vault request");
      run.t2 = { bobRequestIndex: bobRequest.index };
      const pay = await alice.vaultTransfer(bobRequest.request, 300n * MILLI);
      const payEvidence = await record("2", "transfer", "alice-pays-bob-0.3-by-transfer", pay, "positive");
      annotateIndex("alice", alice, pay.change.index, "change");
      expect(pay.inputs.map((input) => input.index)).toEqual([aliceSelf.index]);
      bookTransfer("alice", pay, "bob", bobRequest.index, 300n * MILLI);
      expect(pay.change.amount).toBe(700n * MILLI);
      expect(payEvidence.signers).toEqual([run.sponsor.address]);
      expect(ownerTags(payEvidence)).toEqual([run.vaultTag, run.vaultTag]);

      // Fresh clients: new connections, empty state, nothing but the mnemonic.
      const aliceFresh = await open("alice", { fresh: true });
      const bobFresh = await open("bob", { fresh: true });
      const aliceFound = await aliceFresh.recover();
      const bobFound = await bobFresh.recover();
      expect(unspentOf(aliceFound)).toEqual([[pay.change.index, 700n * MILLI]]);
      expect(spentOf(aliceFound)).toEqual([aliceSelf.index]);
      expect(unspentOf(bobFound)).toEqual([[bobRequest.index, 300n * MILLI]]);
      run.live.alice = aliceFresh;
      run.live.bob = bobFresh;

      const bobUtxo = bobFound.vault.find((utxo) => !utxo.spent)!;
      const release = await bobFresh.vaultRelease(bobUtxo, { amount: 100n * MILLI });
      const releaseEvidence = await record("2", "release", "bob-releases-0.1-keeps-0.2", release, "partial");
      annotateIndex("bob", bobFresh, release.payout.index, "payout");
      annotateIndex("bob", bobFresh, release.change.index, "change");
      bookRelease("bob", bobUtxo, release, 100n * MILLI);
      await bobFresh.sync([release.payout.index]);
      const payoutBalance = bobFresh.balance(release.payout.index);
      expect(payoutBalance).toBe(100n * MILLI);
      const vaultBalance = await bobFresh.vaultBalance();
      expect(vaultBalance).toBe(200n * MILLI);

      const carol = await live("carol");
      const carolRequest = await carol.issueRequest();
      annotateIndex("carol", carol, carolRequest.index, "request");
      const onward = await bobFresh.spend(release.payout.index, carolRequest.request);
      const onwardEvidence = await record("2", "spend", "bob-spends-payout-onward-to-carol", onward);
      ledger.oneTimeOut("bob", release.payout.index);
      ledger.oneTimeIn("carol", carolRequest.index, 100n * MILLI);
      await carol.sync([carolRequest.index]);
      expect(carol.balance(carolRequest.index)).toBe(100n * MILLI);

      return {
        actual:
          `Alice deposited 1 SOL to her own vault request (i=${aliceSelf.index}) and paid Bob's vault request (i=${bobRequest.index}) 0.3 SOL by transfer, ` +
          `change 0.7 SOL to her i=${pay.change.index}; only the sponsor signed and both outputs are tagged with the vault PDA. Fresh mnemonic-only clients found ` +
          `Alice: ${pairs(unspentOf(aliceFound))} (spent: i=${spentOf(aliceFound).join(", ")}); Bob: ${pairs(unspentOf(bobFound))}. ` +
          `Bob released 0.1 SOL to one-time i=${release.payout.index} (balance ${sol(payoutBalance)}) with 0.2 SOL change at i=${release.change.index} ` +
          `(vault balance ${sol(vaultBalance)}), then spent the 0.1 to Carol's request (Carol sees ${sol(carol.balance(carolRequest.index))}).`,
        signatures: [ref(depositEvidence), ref(payEvidence), ref(releaseEvidence), ref(onwardEvidence)],
        leakage: [depositEvidence, payEvidence, releaseEvidence, onwardEvidence].map(leakOf).join(".\n"),
      };
    });
  });

  it("3 · merge: a two-input transfer", { timeout: 900_000 }, async () => {
    await run.report.run("3", async () => {
      const alice = await live("alice");
      const bob = await live("bob");
      const carol = await live("carol");
      const bobRequest = await bob.issueVaultRequest();
      annotateIndex("bob", bob, bobRequest.index, "vault request");
      const pay = await alice.vaultTransfer(bobRequest.request, 300n * MILLI);
      const payEvidence = await record("3", "transfer", "alice-pays-bob-0.3-again", pay, "positive");
      annotateIndex("alice", alice, pay.change.index, "change");
      bookTransfer("alice", pay, "bob", bobRequest.index, 300n * MILLI);

      const held = (await bob.vaultUtxos()).filter((utxo) => !utxo.spent).map((utxo) => utxo.amount).sort((a, b) => (a < b ? -1 : 1));
      expect(held).toEqual([200n * MILLI, 300n * MILLI]);
      const carolRequest = await carol.issueVaultRequest();
      annotateIndex("carol", carol, carolRequest.index, "vault request");
      const merge = await bob.vaultTransfer(carolRequest.request, 450n * MILLI);
      run.t3 = { carolRequest: carolRequest.request };
      const mergeEvidence = await record("3", "transfer", "bob-pays-carol-0.45-from-two-inputs", merge, "two-input");
      annotateIndex("bob", bob, merge.change.index, "change");
      expect(merge.inputs).toHaveLength(2);
      expect(merge.built.vaultCircuit).toBe("transfer2");
      expect(merge.built.circuit.inputs).toBe(2);
      expect(mergeEvidence.shielded.flatMap((event) => event.nullifiers)).toHaveLength(2);
      bookTransfer("bob", merge, "carol", carolRequest.index, 450n * MILLI);
      expect(merge.change.amount).toBe(50n * MILLI);
      const carolBalance = await carol.vaultBalance();
      const bobBalance = await bob.vaultBalance();
      expect(carolBalance).toBe(450n * MILLI);
      expect(bobBalance).toBe(50n * MILLI);
      return {
        actual:
          `Bob held ${held.map(sol).join(" and ")} in the vault and paid Carol's vault request 0.45 SOL with one transfer2 (2 inputs, 2 nullifiers, SPP ${merge.built.circuit.inputs}x${merge.built.circuit.outputs}); ` +
          `his change is ${sol(merge.change.amount)} at i=${merge.change.index}. Carol's vault balance ${sol(carolBalance)}, Bob's ${sol(bobBalance)}.`,
        signatures: [ref(payEvidence), ref(mergeEvidence)],
        leakage: `${leakOf(mergeEvidence)}. A two-input transfer publishes 2 nullifiers, so it is distinguishable from a one-input transfer (see test 9).`,
      };
    });
  });

  it("5 · depositor blindness", { timeout: 900_000 }, async () => {
    await run.report.run("5", async () => {
      const alice = await live("alice");
      const bob = await live("bob");
      const bobRequest = await bob.issueVaultRequest();
      annotateIndex("bob", bob, bobRequest.index, "vault request");
      const deposit = await alice.vaultDeposit(bobRequest.request, 250n * MILLI);
      const depositEvidence = await record("5", "deposit", "alice-deposits-0.25-to-bob", deposit);
      run.ledger.vaultOut("bob", bobRequest.index, 250n * MILLI);

      const bobSelf = await bob.issueVaultRequest();
      annotateIndex("bob", bob, bobSelf.index, "own vault request");
      const depositUtxo = (await bob.vaultUtxos()).find((utxo) => utxo.index === bobRequest.index && !utxo.spent)!;
      const selfTransfer = await bob.vaultTransfer(bobSelf.request, 150n * MILLI, { inputs: [depositUtxo] });
      const transferEvidence = await record("5", "transfer", "bob-transfers-to-himself", selfTransfer, "positive");
      annotateIndex("bob", bob, selfTransfer.change.index, "change");
      bookTransfer("bob", selfTransfer, "bob", bobSelf.index, 150n * MILLI);

      const target = (await bob.vaultUtxos()).find((utxo) => utxo.index === bobSelf.index)!;
      const release = await bob.vaultRelease(target);
      const releaseEvidence = await record("5", "release", "bob-releases-his-new-output", release, "full");
      annotateIndex("bob", bob, release.payout.index, "payout");
      annotateIndex("bob", bob, release.change.index, "change");
      bookRelease("bob", target, release, 150n * MILLI);
      run.t5 = { payoutIndex: release.payout.index };

      const script = await depositorScript(deposit.depositorView, depositEvidence.signature, release.signature);
      await writeFile(join(EVIDENCE_DIR, "depositor-view.json"), `${JSON.stringify(script.evidence, null, 2)}\n`);
      if (script.computedNullifierHits.length > 0) {
        throw new Blocked(`STOP: Alice computed a nullifier that a later transaction published: ${script.computedNullifierHits.join("; ")}`);
      }
      expect(script.spender).toBe(selfTransfer.signature);
      expect(script.singledOut).toBe(false);
      run.report.section(
        "Test 5: depositor blindness",
        [
          `Alice's script ([\`depositor-view.json\`](evidence/m3/depositor-view.json)) holds only what her wallet kept from her deposit \`${depositEvidence.signature.slice(0, 8)}…\`: the vault UTXO's hash and blinding, the change blinding and the deposit's blinding seed.`,
          "",
          ...script.steps.map((step) => `- ${step}`),
        ].join("\n"),
      );
      return {
        actual:
          `Alice's script found the transfer that spent her deposit (\`${script.spender?.slice(0, 8)}…\` = Bob's self-transfer). ` +
          `It tried ${script.attempts} nullifier candidates for the transfer's ${script.transferOutputs} outputs from everything she knows (blindings, seed, SDK blinding derivations): none was ever published. ` +
          `For the release she is left with the public candidate set of ${script.releaseCandidates} vault UTXOs, minus her own spent deposit: ${script.remainingCandidates}; she cannot single it out.`,
        signatures: [ref(depositEvidence), ref(transferEvidence), ref(releaseEvidence)],
        leakage: "To Alice: when her deposit was spent, and by which transaction; the spender's outputs are vault UTXOs like any other. To the public: as for any transfer and release.",
      };
    });
  });

  it("6 · rejections", { timeout: 2_400_000 }, async () => {
    await run.report.run("6", async () => {
      const alice = await live("alice");
      const bob = await live("bob");
      const carol = await live("carol");
      const roles = run.recorder.roles;
      const rows: { case: string; result: Refusal; expected?: string; note: string }[] = [];
      const refs: SignatureRef[] = [];

      const held = (await bob.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount > 0n).sort((a, b) => (a.amount < b.amount ? -1 : 1));
      expect(held.map((utxo) => utxo.amount)).toEqual([50n * MILLI, 100n * MILLI]);
      const [small, large] = held as [FoundVaultUtxo, FoundVaultUtxo];
      const aliceRequest = await alice.issueVaultRequest();
      annotateIndex("alice", alice, aliceRequest.index, "vault request");
      const payment = 120n * MILLI;

      for (const [position, label] of [
        [0, "a. wrong secret on input 1 of 2"],
        [1, "b. wrong secret on input 2 of 2"],
      ] as const) {
        const secrets: (Uint8Array | undefined)[] = [undefined, undefined];
        secrets[position] = randomSecret();
        const result = await refusal(bob.prepareVaultTransfer(aliceRequest.request, payment, { inputs: [small, large], secrets }), roles);
        rows.push({ case: label, result, note: `A random secret for input ${position + 1}: Poseidon(TAG_CLAIM, secret) differs from its claim, so witness generation fails. ${result.detail.slice(0, 140)}` });
      }

      const overdrawn = await refusal(
        bob.prepareVaultTransfer(aliceRequest.request, payment, { inputs: [small, large], changeAmount: small.amount + large.amount - payment + 1n }),
        roles,
      );
      rows.push({ case: "c. outputs exceed inputs by one lamport", result: overdrawn, note: `Change set to inputs - payment + 1: the circuit pours both inputs into the change and requires its amount to equal the declared one. ${overdrawn.detail.slice(0, 140)}` });

      const duplicateWallet = await refusal(bob.prepareVaultTransfer(aliceRequest.request, payment, { inputs: [large, large] }), roles);
      const duplicate = await refusal(bob.prepareVaultTransfer(aliceRequest.request, 10n * MILLI, { inputs: [large, large], allowDuplicateInputs: true }), roles);
      rows.push({
        case: "d. the same UTXO as both inputs",
        result: duplicate,
        note: `b2-core refuses first (${duplicateWallet.code}, stage ${duplicateWallet.stage}); handed to the circuit anyway it is refused at stage ${duplicate.stage}: the circuit requires the two input hashes to differ. ${duplicate.detail.slice(0, 140)}`,
      });

      await bob.sync([run.t5!.payoutIndex]);
      const note = bob.programInputs(run.t5!.payoutIndex)[0];
      expect(note).toBeDefined();
      const notVault = await refusal(bob.prepareVaultTransfer(aliceRequest.request, 10n * MILLI, { inputs: [{ ...large, walletUtxo: note! }] }), roles);
      rows.push({ case: "e. a UTXO not owned by the vault", result: notVault, note: `Bob's own payout note (one-time i=${run.t5!.payoutIndex}, no vault terms) as the input. ${notVault.detail.slice(0, 160)}` });

      // f. Outputs changed after proving; the untampered proofs then land.
      const prepared = await bob.prepareVaultTransfer(aliceRequest.request, payment, { inputs: [small, large] });
      const resend = (transact: typeof prepared.transact) =>
        vaultTransferInstruction({ programId: VAULT_PROGRAM_ID, conn: run.conn, sponsor: run.sponsor.signer, proof: prepared.programProof, transact }).then((instruction) =>
          sendVaultInstruction(run.conn, run.sponsor.signer, instruction),
        );
      const flipped = bytes32(new Uint8Array(prepared.transact.outputs[0]!.utxoHash));
      flipped[31] = (flipped[31] ?? 0) ^ 1;
      const changedHash = await refusal(resend({ ...prepared.transact, outputs: prepared.transact.outputs.map((output, index) => (index === 0 ? { ...output, utxoHash: flipped } : output)) }), roles);
      const attacker = bytes32(new Uint8Array(addressEncoder.encode(bob.mainAddress)));
      const changedOwner = await refusal(
        resend({ ...prepared.transact, outputs: prepared.transact.outputs.map((output, index) => (index === 1 ? { ...output, ownerTag: { kind: "inline" as const, value: attacker } } : output)) }),
        roles,
      );
      const control = await sendPreparedVault(run.conn, prepared);
      const controlEvidence = await record("6", "transfer", "control-bob-pays-alice-0.12-from-two-inputs", { signature: control.signature, built: prepared.built }, "two-input");
      annotateIndex("bob", bob, prepared.change.index, "change");
      bookTransfer("bob", prepared, "alice", aliceRequest.index, payment);
      refs.push(ref(controlEvidence));
      rows.push({
        case: "f. outputs changed after proving",
        result: changedHash.refused && changedOwner.refused ? changedHash : { ...changedHash, refused: false },
        note: `Payment commitment changed: refused at ${changedHash.stage} (${changedHash.detail.slice(0, 120)}). Change owner tag changed: refused at ${changedOwner.stage} (${changedOwner.detail.slice(0, 120)}). Unaltered, the same proofs landed (control).`,
      });

      // g. A second spend of a UTXO a transfer already spent.
      const spent = (await bob.vaultUtxos()).find((utxo) => utxo.spent && utxo.amount >= 10n * MILLI)!;
      const aliceRequest2 = await alice.issueVaultRequest();
      annotateIndex("alice", alice, aliceRequest2.index, "vault request");
      const secondWallet = await refusal(bob.vaultTransfer(aliceRequest2.request, 10n * MILLI, { inputs: [spent] }), roles);
      const second = await refusal(
        bob.prepareVaultTransfer(aliceRequest2.request, 10n * MILLI, { inputs: [spent] }).then((built) => sendPreparedVault(run.conn, built)),
        roles,
      );
      const probe = async (nullifier: Uint8Array) =>
        run.conn.client.getNonInclusionProofs(run.conn.client.tree, [bytes32(nullifier)]).then(
          () => "a non-inclusion proof",
          (error: unknown) => `a refusal (${sanitize(error instanceof Error ? error.message : String(error)).slice(0, 100)})`,
        );
      const [spentProbe, freshProbe] = [await probe(spent.nullifier), await probe(randomSecret())];
      rows.push({
        case: "g. a second spend",
        result: second,
        note:
          `Bob's i=${spent.index}, spent by an earlier transfer. b2-core refuses first (${secondWallet.code}, stage ${secondWallet.stage}); forcing the build anyway is refused at stage ${second.stage} (${second.detail.slice(0, 100)}). ` +
          `Asked directly, Photon answers the spent nullifier with ${spentProbe} and a fresh one with ${freshProbe}: the nullifier is already in the nullifier tree, so no valid spend proof exists.`,
      });
      expect(spentProbe).toMatch(/^a refusal/);
      expect(freshProbe).toBe("a non-inclusion proof");

      // Wallet rules.
      const reuse = await refusal(alice.vaultRequest(aliceRequest.index), roles);
      rows.push({ case: "h. wallet rule: a request index used twice", result: reuse, note: `Alice asks for a second request at i=${aliceRequest.index}: ${reuse.code}.` });
      const repay = await refusal(bob.prepareVaultTransfer(run.t3!.carolRequest, MILLI), roles);
      rows.push({
        case: "i. wallet rule: paying a request this wallet already paid",
        result: repay,
        note: `Bob tries to pay Carol's request again, which he paid in test 3: ${repay.code}. Outputs show one-time keys, so only the wallet that paid a request knows it was paid.`,
      });

      // j. Account checks, on each kind of vault instruction; each control then lands.
      const bobRequest = await bob.issueVaultRequest();
      annotateIndex("bob", bob, bobRequest.index, "vault request");
      const carolRequest = await carol.issueVaultRequest();
      annotateIndex("carol", carol, carolRequest.index, "vault request");
      const aliceHolding = (await alice.vaultUtxos()).find((utxo) => !utxo.spent && utxo.amount === 400n * MILLI)!;
      const subjects: { name: string; prepared: PreparedVaultTransaction; bumpOffset: number; land: (signature: Signature) => Promise<Evidence> }[] = [];
      const preparedTransfer = await carol.prepareVaultTransfer(bobRequest.request, 200n * MILLI);
      subjects.push({
        name: "transfer",
        prepared: preparedTransfer,
        bumpOffset: 1 + 128,
        land: async (signature) => {
          const evidence = await record("6", "transfer", "control-carol-pays-bob-0.2", { signature, built: preparedTransfer.built }, "positive");
          annotateIndex("carol", carol, preparedTransfer.change.index, "change");
          bookTransfer("carol", preparedTransfer, "bob", bobRequest.index, 200n * MILLI);
          return evidence;
        },
      });
      const preparedRelease = await alice.prepareVaultRelease(aliceHolding, { amount: 100n * MILLI });
      subjects.push({
        name: "release",
        prepared: preparedRelease,
        bumpOffset: 1 + 128,
        land: async (signature) => {
          const evidence = await record("6", "release", "control-alice-releases-0.1", { signature, built: preparedRelease.built }, "partial");
          annotateIndex("alice", alice, preparedRelease.payout.index, "payout");
          annotateIndex("alice", alice, preparedRelease.change.index, "change");
          bookRelease("alice", aliceHolding, preparedRelease, 100n * MILLI);
          return evidence;
        },
      });
      const preparedDeposit = await alice.prepareVaultDeposit(carolRequest.request, 50n * MILLI);
      subjects.push({
        name: "deposit",
        prepared: preparedDeposit,
        bumpOffset: 1 + 128 + 33,
        land: async (signature) => {
          const evidence = await record("6", "deposit", "control-alice-deposits-0.05-to-carol", { signature, built: preparedDeposit.built });
          run.ledger.vaultOut("carol", carolRequest.index, 50n * MILLI);
          return evidence;
        },
      });
      const stranger = await generateKeyPairSigner();
      const otherTree = (await generateKeyPairSigner()).address;
      const checks: { check: string; expected: string; tamper: (instruction: Instruction, bumpOffset: number) => Instruction }[] = [
        { check: "wrong privacy program ID", expected: "InvalidShieldedPoolProgram", tamper: (ix) => replaceAccount(ix, OWN_ACCOUNTS + SPP_OFFSETS.program, SYSTEM_PROGRAM) },
        { check: "wrong tree (output tree)", expected: "WrongTree", tamper: (ix) => replaceAccount(ix, OWN_ACCOUNTS + SPP_OFFSETS.outputTree, otherTree, AccountRole.WRITABLE) },
        { check: "wrong tree (input tree)", expected: "WrongTree", tamper: (ix) => replaceAccount(ix, OWN_ACCOUNTS + SPP_OFFSETS.inputTree, otherTree, AccountRole.WRITABLE) },
        {
          check: "wrong vault bump",
          expected: "WrongVaultBump",
          tamper: (ix, offset) => {
            expect(ix.data?.[offset], "the bump byte").toBe(run.vaultBump);
            return withData(ix, offset, (run.vaultBump + 255) % 256);
          },
        },
        {
          check: "unexpected signer",
          expected: "UnexpectedSigner",
          tamper: (ix) => ({ ...ix, accounts: [...(ix.accounts ?? []), { address: stranger.address, role: AccountRole.READONLY_SIGNER, signer: stranger }] }),
        },
        { check: "extra account", expected: "UnexpectedAccounts", tamper: (ix) => ({ ...ix, accounts: [...(ix.accounts ?? []), { address: SYSTEM_PROGRAM, role: AccountRole.READONLY }] }) },
      ];
      const accountRows: string[] = [];
      for (const subject of subjects) {
        for (const check of checks) {
          const result = await refusal(sendVaultInstruction(run.conn, run.sponsor.signer, check.tamper(subject.prepared.instruction, subject.bumpOffset)), roles);
          const name = vaultErrorName(result);
          accountRows.push(`| ${subject.name} | ${check.check} | ${result.refused ? "yes" : "**no**"} | ${name ?? result.code} | ${name === check.expected ? "yes" : "**no**"} |`);
          rows.push({ case: `j. ${check.check} (${subject.name})`, result, expected: check.expected, note: result.detail.slice(0, 160) });
        }
        const landed = await sendPreparedVault(run.conn, subject.prepared);
        refs.push(ref(await subject.land(landed.signature)));
      }

      run.report.section(
        "Test 6: rejections",
        [
          "| Case | Refused | Stage | Code | Detail |",
          "|------|---------|-------|------|--------|",
          ...rows.filter((row) => !row.case.startsWith("j.")).map((row) => `| ${row.case} | ${row.result.refused ? "yes" : "**no**"} | ${row.result.stage} | ${row.result.code} | ${row.note.replaceAll("|", "\\|")} |`),
          "",
          "Account checks: each tampered instruction is otherwise valid (its proofs verify). The vault program refuses it before any CPI; the untampered instruction then lands as the control.",
          "",
          "| Instruction | Check | Refused | Vault error | As expected |",
          "|-------------|-------|---------|-------------|-------------|",
          ...accountRows,
          "",
          "Stages: `request`/`policy` = b2-core before any I/O or signing; `circuit` = witness generation in `vault-prover`; `prover` = the privacy pool's proof; `program` = preflight simulation of the vault program or the shielded pool.",
        ].join("\n"),
      );
      for (const row of rows) {
        expect(row.result.refused, row.case).toBe(true);
        if (row.expected) expect(vaultErrorName(row.result), row.case).toBe(row.expected);
      }
      expect(duplicateWallet.refused).toBe(true);
      expect(secondWallet.refused).toBe(true);
      expect(reuse.code).toBe("REQUEST_INDEX_USED");
      expect(repay.code).toBe("REQUEST_ALREADY_PAID");
      return {
        actual: rows.map((row) => `${row.case}: ${row.result.refused ? "refused" : "ACCEPTED"} at ${row.result.stage} (${vaultErrorName(row.result) ?? row.result.code})`).join("; "),
        signatures: refs,
        leakage: "Refused attempts never land. The four controls leak what any transfer, release or deposit leaks.",
      };
    });
  });

  it("7 · recovery from the mnemonic alone", { timeout: 900_000 }, async () => {
    await run.report.run("7", async () => {
      const lines: string[] = [];
      for (const actor of ["alice", "bob", "carol"] as const) {
        const previous = run.live[actor];
        const store = previous ? run.stores.get(previous) : undefined;
        await store?.clear();
        previous?.destroy();
        delete run.live[actor];
        const fresh = await open(actor, { fresh: true });
        const recovery = await fresh.recover();
        run.live[actor] = fresh;
        expect(unspentOf(recovery), `${actor} unspent vault UTXOs`).toEqual(run.ledger.unspent(actor));
        expect(spentOf(recovery), `${actor} spent vault UTXOs`).toEqual(run.ledger.spent(actor));
        expect(recovery.vaultBalance, `${actor} vault balance`).toBe(run.ledger.vaultBalance(actor));
        expect(oneTimeOf(recovery), `${actor} one-time balances`).toEqual(run.ledger.oneTimeBalances(actor));
        lines.push(
          `| ${actor} | ${sol(recovery.vaultBalance)} | ${pairs(unspentOf(recovery))} | ${spentOf(recovery).join(", ") || "none"} | ${pairs(oneTimeOf(recovery))} | ${recovery.usedIndices.length} (max i=${Math.max(0, ...recovery.usedIndices)}) | ${recovery.scannedThrough} |`,
        );
      }
      run.report.section(
        "Test 7: recovery",
        [
          `Each wallet's state directory was deleted and a new client opened with only the mnemonic. Recovery scans every transaction tagged with the vault PDA, tries the address key and keys i=1, 2, … until ${VAULT_GAP_LIMIT} consecutive unused indices on each vault output's R and one-time key, decrypts the matches, checks each claim against the derived secret, then syncs the one-time keys it found and the M1 request keys with the same gap limit. Every number below equals the test's own ledger.`,
          "",
          "| Actor | Vault balance | Unspent vault UTXOs | Spent vault UTXOs (index) | One-time balances | Used indices | Scanned through |",
          "|-------|---------------|---------------------|---------------------------|-------------------|--------------|-----------------|",
          ...lines,
        ].join("\n"),
      );
      return {
        actual: `Recovered exactly, from the mnemonic alone: ${["alice", "bob", "carol"].map((actor) => `${actor} vault ${sol(run.ledger.vaultBalance(actor as Actor))}, one-time ${pairs(run.ledger.oneTimeBalances(actor as Actor))}`).join("; ")}.`,
        signatures: [],
        leakage: `None new: recovery reads the vault tag's transactions, nullifier lookups for the found UTXOs, and per-key tag lookups for one-time keys (as M1 sync does).`,
      };
    });
  });

  it("8 · build rules and parser fuzzing", { timeout: 3_600_000 }, async () => {
    await run.report.run("8", async () => {
      const cases = [
        { name: "no key feature", args: ["check", "-p", "vault-program"], mustFail: true, needle: "select the verifying keys" },
        { name: "`mainnet` + `test-keys`", args: ["check", "-p", "vault-program", "--features", "mainnet,test-keys"], mustFail: true, needle: "mainnet" },
        { name: "`ceremony-keys`", args: ["check", "-p", "vault-program", "--features", "ceremony-keys"], mustFail: true, needle: "ceremony" },
        { name: "`mainnet` + `ceremony-keys`", args: ["check", "-p", "vault-program", "--features", "mainnet,ceremony-keys"], mustFail: true, needle: "ceremony" },
        { name: "`test-keys` + `ceremony-keys`", args: ["check", "-p", "vault-program", "--features", "test-keys,ceremony-keys"], mustFail: true, needle: "exclusive" },
        { name: "`test-keys`", args: ["check", "-p", "vault-program", "--features", "test-keys"], mustFail: false, needle: "" },
        {
          name: "SBF program, no key feature",
          args: ["build-sbf", "--tools-version", "v1.54", "--manifest-path", "program/Cargo.toml", "--sbf-out-dir", join(VAULT_DIR, "target", "keyless-check"), "--", "--features", "bpf-entrypoint"],
          mustFail: true,
          needle: "select the verifying keys",
        },
      ];
      const results: { name: string; mustFail: boolean; failed: boolean; correct: boolean; message: string }[] = [];
      for (const entry of cases) {
        const outcome = await cargo(entry.args);
        const failed = !outcome.ok;
        const correct = entry.mustFail ? failed && outcome.output.includes(entry.needle) : !failed;
        results.push({ name: entry.name, mustFail: entry.mustFail, failed, correct, message: failed ? firstCompileError(outcome.output) : "compiles" });
      }
      await rm(join(VAULT_DIR, "target", "keyless-check"), { recursive: true, force: true });

      const fuzzPath = join(VAULT_DIR, "target", "results", "fuzz.json");
      await rm(fuzzPath, { force: true });
      const fuzz = await cargo(["test", "--release", "-p", "vault-program", "--features", "test-keys", "--test", "fuzz", "--", "--nocapture"]);
      const fuzzResult = fuzz.ok
        ? (JSON.parse(await readFile(fuzzPath, "utf8")) as { seed: string; parsers: { name: string; cases: number; accepted: number; rejected: number; panics: number }[] })
        : undefined;
      await writeFile(join(EVIDENCE_DIR, "build-rules.json"), `${JSON.stringify({ cases: results, fuzz: fuzzResult ?? { failed: sanitize(fuzz.output).slice(-2000) } }, null, 2)}\n`);
      run.report.section(
        "Test 8: build rules",
        [
          "| Build | Fails to compile | As required | First error |",
          "|-------|------------------|-------------|-------------|",
          ...results.map((entry) => `| ${entry.name} | ${entry.failed ? "yes" : "no"} | ${entry.correct ? "yes" : "**no**"} | ${entry.message.replaceAll("|", "\\|")} |`),
          "",
          fuzzResult
            ? `Fuzz (\`programs/vault/program/tests/fuzz.rs\`, seed ${fuzzResult.seed}): ` +
              fuzzResult.parsers.map((parser) => `${parser.name}: ${parser.cases} inputs, ${parser.accepted} parsed, ${parser.rejected} rejected, ${parser.panics} panics`).join("; ") +
              ". Inputs are random bytes plus mutations (bit flips, overwrites, truncations, extensions, length fields set to extremes) of valid encodings; each parse runs under `catch_unwind`."
            : "The fuzz run failed; see build-rules.json.",
        ].join("\n"),
      );
      for (const entry of results) expect(entry.correct, entry.name).toBe(true);
      expect(fuzzResult, "fuzz result").toBeDefined();
      for (const parser of fuzzResult!.parsers) expect(parser.panics, parser.name).toBe(0);
      const totalCases = fuzzResult!.parsers.reduce((sum, parser) => sum + parser.cases, 0);
      return {
        actual:
          `${results.filter((entry) => entry.mustFail && entry.failed).length} forbidden builds fail to compile with the intended compile_error (` +
          results.filter((entry) => entry.failed).map((entry) => entry.name).join(", ") +
          `); \`test-keys\` alone compiles. Fuzz: ${totalCases} inputs over ${fuzzResult!.parsers.map((parser) => parser.name).join(", ")}, 0 panics.`,
        signatures: [],
        leakage: "None (build and host-only checks).",
      };
    });
  });

  it("9 · uniformity (evidence)", { timeout: 3_600_000 }, async () => {
    await run.report.run("9", async () => {
      const dave = await live("dave");
      const erin = await live("erin");
      await fund("dave", 3n * SOL);
      const daveSelf = await dave.issueVaultRequest();
      annotateIndex("dave", dave, daveSelf.index, "own vault request");
      await record("9", "deposit", "dave-deposits-2-sol-to-own-vault-request", await dave.vaultDeposit(daveSelf.request, 2n * SOL));
      run.ledger.vaultOut("dave", daveSelf.index, 2n * SOL);

      const groups: Record<string, { evidence: Evidence; built: VaultBuilt }[]> = { positive: [], zero: [], partial: [], full: [] };
      for (const [group, amount] of [
        ["positive", 10n * MILLI],
        ["zero", 0n],
      ] as const) {
        for (let k = 0; k < UNIFORMITY_COUNT; k++) {
          const request = await erin.issueVaultRequest();
          annotateIndex("erin", erin, request.index, "vault request");
          const sent = await dave.vaultTransfer(request.request, amount);
          annotateIndex("dave", dave, sent.change.index, "change");
          bookTransfer("dave", sent, "erin", request.index, amount);
          groups[group]!.push({ evidence: await record("9", "transfer", `dave-pays-erin-${group}-${k + 1}`, sent, group), built: sent.built });
        }
      }
      for (let k = 0; k < UNIFORMITY_COUNT; k++) {
        const holding = (await dave.vaultUtxos()).filter((utxo) => !utxo.spent).sort((a, b) => (a.amount > b.amount ? -1 : 1))[0]!;
        const sent = await dave.vaultRelease(holding, { amount: 20n * MILLI });
        annotateIndex("dave", dave, sent.payout.index, "payout");
        annotateIndex("dave", dave, sent.change.index, "change");
        bookRelease("dave", holding, sent, 20n * MILLI);
        groups["partial"]!.push({ evidence: await record("9", "release", `dave-partial-release-${k + 1}`, sent, "partial"), built: sent.built });
      }
      const erinPositive = (await erin.vaultUtxos()).filter((utxo) => !utxo.spent && utxo.amount === 10n * MILLI);
      expect(erinPositive).toHaveLength(UNIFORMITY_COUNT);
      for (const [k, holding] of erinPositive.entries()) {
        const sent = await erin.vaultRelease(holding);
        annotateIndex("erin", erin, sent.payout.index, "payout");
        annotateIndex("erin", erin, sent.change.index, "change");
        bookRelease("erin", holding, sent, holding.amount);
        groups["full"]!.push({ evidence: await record("9", "release", `erin-full-release-${k + 1}`, sent, "full"), built: sent.built });
      }

      const shapes: Record<string, Shape[]> = {};
      for (const [group, entries] of Object.entries(groups)) shapes[group] = await Promise.all(entries.map((entry) => run9Shape(entry.evidence, entry.built)));
      const compare = (members: readonly string[]) => {
        const all = members.flatMap((group) => shapes[group]!);
        return Object.fromEntries(SHAPE_KEYS.map((key) => [key, [...new Set(all.map((shape) => shape[key]))]])) as Record<keyof Shape, string[]>;
      };
      const transferValues = compare(["positive", "zero"]);
      const releaseValues = compare(["partial", "full"]);
      const cu = (group: string) => groups[group]!.map((entry) => entry.evidence.computeUnitsConsumed ?? 0);
      const cuOf = (members: readonly string[]) => {
        const values = members.flatMap(cu);
        return { min: Math.min(...values), median: median(values), max: Math.max(...values) };
      };
      const twoInput = run.ops.filter((op) => op.kind === "transfer" && op.group === "two-input");
      const twoInputShapes = await Promise.all(twoInput.map((op) => run9Shape(op.evidence, op.built)));
      const differences = (values: Record<keyof Shape, string[]>) => SHAPE_KEYS.filter((key) => values[key].length > 1);
      const evidence = {
        groups: Object.fromEntries(Object.entries(groups).map(([group, entries]) => [group, entries.map((entry, index) => ({ signature: entry.evidence.signature, computeUnits: entry.evidence.computeUnitsConsumed, ...shapes[group]![index] }))])),
        transfers: { values: transferValues, differences: differences(transferValues), computeUnits: { positive: cuOf(["positive"]), zero: cuOf(["zero"]), all: cuOf(["positive", "zero"]) } },
        releases: { values: releaseValues, differences: differences(releaseValues), computeUnits: { partial: cuOf(["partial"]), full: cuOf(["full"]), all: cuOf(["partial", "full"]) } },
        twoInputTransfers: twoInput.map((op, index) => ({ signature: op.evidence.signature, computeUnits: op.evidence.computeUnitsConsumed, ...twoInputShapes[index] })),
      };
      await writeFile(join(EVIDENCE_DIR, "uniformity.json"), `${JSON.stringify(evidence, null, 2)}\n`);
      const describeValues = (values: Record<keyof Shape, string[]>) =>
        SHAPE_KEYS.map((key) => `| ${key} | ${values[key].length === 1 ? "identical" : `**${values[key].length} values**`} | ${values[key].map((value) => `\`${value}\``).join("<br>")} |`);
      const cuRow = (label: string, value: { min: number; median: number; max: number }) => `| ${label} | ${value.min} | ${value.median} | ${value.max} |`;
      run.report.section(
        "Test 9: uniformity",
        [
          `${UNIFORMITY_COUNT} transfers with a positive payment (Dave → Erin, 0.01 SOL), ${UNIFORMITY_COUNT} with a zero payment (Dave → Erin), ${UNIFORMITY_COUNT} partial releases (Dave, 0.02 SOL each) and ${UNIFORMITY_COUNT} full releases (Erin, each of her 0.01 SOL UTXOs). ` +
            "Accounts and signers are compared as roles (sponsor, vault PDA, tree, pool, system, other); logs as a hash of the log lines with numbers and addresses masked. Per-transaction values: [`uniformity.json`](evidence/m3/uniformity.json).",
          "",
          "#### Transfers (positive and zero payment together)",
          "",
          "| Property | Across all 20 | Values |",
          "|----------|---------------|--------|",
          ...describeValues(transferValues),
          "",
          "#### Releases (partial and full together)",
          "",
          "| Property | Across all 20 | Values |",
          "|----------|---------------|--------|",
          ...describeValues(releaseValues),
          "",
          "#### Compute units",
          "",
          "| Group | Min | Median | Max |",
          "|-------|-----|--------|-----|",
          cuRow("transfer, positive payment", cuOf(["positive"])),
          cuRow("transfer, zero payment", cuOf(["zero"])),
          cuRow("all one-input transfers", cuOf(["positive", "zero"])),
          cuRow("partial release", cuOf(["partial"])),
          cuRow("full release", cuOf(["full"])),
          cuRow("all releases", cuOf(["partial", "full"])),
          "",
          `Two-input transfers in this run (${twoInput.length}) are a second, distinguishable kind: ${twoInputShapes[0] ? `${twoInputShapes[0].nullifiers} nullifiers, ${twoInputShapes[0].txBytes} bytes, circuit \`${twoInputShapes[0].circuit}\`, accounts \`${twoInputShapes[0].accounts}\`` : "none"}. The pinned design has two transfer circuits, so input count is public.`,
        ].join("\n"),
      );
      return {
        actual:
          `Transfers (20): ${differences(transferValues).length === 0 ? "bytes, accounts, signers, circuit, nullifiers, payload sizes, owner tags and log template identical" : `differ in ${differences(transferValues).join(", ")}`}; ` +
          `CU min/median/max ${cuOf(["positive", "zero"]).min}/${cuOf(["positive", "zero"]).median}/${cuOf(["positive", "zero"]).max} (positive ${cuOf(["positive"]).min}/${cuOf(["positive"]).median}/${cuOf(["positive"]).max}, zero ${cuOf(["zero"]).min}/${cuOf(["zero"]).median}/${cuOf(["zero"]).max}). ` +
          `Releases (20): ${differences(releaseValues).length === 0 ? "identical in the same properties" : `differ in ${differences(releaseValues).join(", ")}`}; ` +
          `CU ${cuOf(["partial", "full"]).min}/${cuOf(["partial", "full"]).median}/${cuOf(["partial", "full"]).max} (partial ${cuOf(["partial"]).min}/${cuOf(["partial"]).median}/${cuOf(["partial"]).max}, full ${cuOf(["full"]).min}/${cuOf(["full"]).median}/${cuOf(["full"]).max}).`,
        signatures: [ref(groups["positive"]![0]!.evidence), ref(groups["zero"]![0]!.evidence), ref(groups["partial"]![0]!.evidence), ref(groups["full"]![0]!.evidence)],
        leakage: "Within a kind, only compute units vary, and they vary inside each subgroup as much as between subgroups. A release names its payout's one-time address; a transfer names no participant.",
      };
    });
  });

  it("10 · linkage (evidence)", { timeout: 1_200_000 }, async () => {
    await run.report.run("10", async () => {
      const carol = await live("carol");
      const dave = await live("dave");
      const erin = await live("erin");
      const frank = await live("frank");
      await fund("frank", SOL);
      const refs: SignatureRef[] = [];

      const daveRequest = await dave.issueVaultRequest();
      annotateIndex("dave", dave, daveRequest.index, "vault request");
      const transfer = await carol.prepareVaultTransfer(daveRequest.request, 50n * MILLI);
      const lateRequest = await erin.issueVaultRequest();
      annotateIndex("erin", erin, lateRequest.index, "vault request");
      const late1 = await frank.vaultDeposit(lateRequest.request, 30n * MILLI);
      refs.push(ref(await record("10", "deposit", "frank-late-deposit-before-the-transfer", late1)));
      run.ledger.vaultOut("erin", lateRequest.index, 30n * MILLI);
      const sentTransfer = await sendPreparedVault(run.conn, transfer);
      const transferEvidence = await record("10", "transfer", "carol-pays-dave-0.05", { signature: sentTransfer.signature, built: transfer.built }, "positive");
      annotateIndex("carol", carol, transfer.change.index, "change");
      bookTransfer("carol", transfer, "dave", daveRequest.index, 50n * MILLI);
      refs.push(ref(transferEvidence));

      const holding = (await dave.vaultUtxos()).filter((utxo) => !utxo.spent).sort((a, b) => (a.amount > b.amount ? -1 : 1))[0]!;
      const release = await dave.prepareVaultRelease(holding, { amount: 10n * MILLI });
      const lateRequest2 = await erin.issueVaultRequest();
      annotateIndex("erin", erin, lateRequest2.index, "vault request");
      const late2 = await frank.vaultDeposit(lateRequest2.request, 30n * MILLI);
      refs.push(ref(await record("10", "deposit", "frank-late-deposit-before-the-release", late2)));
      run.ledger.vaultOut("erin", lateRequest2.index, 30n * MILLI);
      const sentRelease = await sendPreparedVault(run.conn, release);
      const releaseEvidence = await record("10", "release", "dave-releases-0.01", { signature: sentRelease.signature, built: release.built }, "partial");
      annotateIndex("dave", dave, release.payout.index, "payout");
      annotateIndex("dave", dave, release.change.index, "change");
      bookRelease("dave", holding, release, 10n * MILLI);
      refs.push(ref(releaseEvidence));

      const observe = (signature: string) => observeVaultSpend(run.conn, { vaultProgramId: VAULT_PROGRAM_ID, vaultTag: run.vaultTag, signature });
      const transferObservation = await observe(sentTransfer.signature);
      const releaseObservation = await observe(sentRelease.signature);
      const createdByDepositsAndTransfers = releaseObservation.utxos.filter((utxo) => utxo.createdBy === "deposit" || utxo.createdBy === "transfer").length;
      expect(createdByDepositsAndTransfers).toBeGreaterThanOrEqual(10);
      for (const [observation, late] of [
        [transferObservation, late1.signature],
        [releaseObservation, late2.signature],
      ] as const) {
        const lateUtxo = observation.utxos.find((utxo) => utxo.signature === late);
        expect(lateUtxo?.status, "the late deposit").toBe("excluded");
        expect(observation.utxos.filter((utxo) => utxo.createdBySpend).every((utxo) => utxo.status === "excluded")).toBe(true);
      }
      await writeFile(join(EVIDENCE_DIR, "linkage.json"), `${JSON.stringify({ transfer: transferObservation, release: releaseObservation }, null, 2)}\n`);
      const excluded = (observation: SpendObservation) => {
        const reasons = new Map<string, number>();
        for (const utxo of observation.utxos.filter((entry) => entry.status === "excluded")) {
          const reason = utxo.createdBySpend ? "its own outputs" : !utxo.landedBeforeSpend ? "landed after it" : `appended after its root (${utxo.createdBy} at leaf ${utxo.leafIndex})`;
          reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
        }
        return [...reasons.entries()].map(([reason, count]) => `${count} × ${reason}`).join(", ");
      };
      const summary = (observation: SpendObservation) => {
        const candidates = observation.utxos.filter((utxo) => utxo.status === "candidate");
        const count = (kind: string) => candidates.filter((utxo) => utxo.createdBy === kind).length;
        return { candidates, text: `${candidates.length} candidates (${count("deposit")} from deposits, ${count("transfer")} from transfers, ${count("release")} release change outputs)` };
      };
      const section = (title: string, observation: SpendObservation) => [
        `#### ${title}: \`${observation.spend.signature}\``,
        "",
        `${summary(observation).text} of ${observation.utxos.length} vault UTXOs in the tree.`,
        "",
        "| Excluded vault UTXO (leaf) | Created by | Reason |",
        "|----------------------------|------------|--------|",
        ...observation.utxos
          .filter((utxo) => utxo.status === "excluded")
          .map((utxo) => `| ${utxo.leafIndex} (\`${utxo.signature.slice(0, 8)}…\`) | ${utxo.createdBy}${utxo.creatorSigners.length > 0 ? ` by ${utxo.creatorSigners.map(role).join(", ")}` : ""} | ${utxo.reasons.join("; ")} |`),
        "",
        ...observation.facts.map((fact) => `- Fact: ${fact}`),
        ...observation.inferences.filter((line) => !line.startsWith("Excluded")).map((inference) => `- Inference: ${inference}`),
      ];
      run.report.section(
        "Test 10: linkage",
        [
          "Carol's transfer and Dave's release were each proved, then a deposit by Frank landed, then the spend was sent. The observer uses public data only; the full candidate lists are in [`linkage.json`](evidence/m3/linkage.json).",
          "",
          ...section("Transfer", transferObservation),
          "",
          ...section("Release", releaseObservation),
        ].join("\n"),
      );
      return {
        actual:
          `${createdByDepositsAndTransfers} vault UTXOs created by deposits and transfers. Transfer: ${summary(transferObservation).text}; release: ${summary(releaseObservation).text}. ` +
          `Excluded: ${[transferObservation, releaseObservation].map((observation) => `${observation.spend.kind} ${excluded(observation)}`).join("; ")}. ` +
          "Spent UTXOs cannot be excluded: nullifiers do not say which UTXO they spend.",
        signatures: refs,
        leakage: "To the public: one (transfer) or one (release) of the candidates was spent; amounts and owners hidden. A release also names its payout's one-time address.",
      };
    });
  });

  it("11 · costs and reproducibility (evidence)", { timeout: 3_600_000 }, async () => {
    await run.report.run("11", async () => {
      const classes: { name: string; select: (op: Op) => boolean }[] = [
        { name: "deposit", select: (op) => op.kind === "deposit" && op.built !== undefined },
        { name: "transfer (1 input)", select: (op) => op.kind === "transfer" && op.built?.vaultCircuit === "transfer1" },
        { name: "transfer (2 inputs)", select: (op) => op.kind === "transfer" && op.built?.vaultCircuit === "transfer2" },
        { name: "release (partial)", select: (op) => op.kind === "release" && op.group === "partial" },
        { name: "release (full)", select: (op) => op.kind === "release" && op.group === "full" },
      ];
      const range = (values: readonly number[]) => (values.length === 0 ? "—" : Math.min(...values) === Math.max(...values) ? String(values[0]) : `${Math.min(...values)}–${Math.max(...values)}`);
      const costRows = classes.map(({ name, select }) => {
        const ops = run.ops.filter(select);
        const cu = ops.map((op) => op.evidence.computeUnitsConsumed ?? 0);
        const programMs = ops.map((op) => Math.round(op.built?.programProveMs ?? 0));
        const sppMs = ops.map((op) => Math.round(op.built?.sppProveMs ?? 0));
        const vaultData = ops.map((op) => op.evidence.instructions.find((instruction) => instruction.programId === VAULT_PROGRAM_ID)?.dataLength ?? 0);
        return {
          name,
          n: ops.length,
          bytes: range(ops.map((op) => op.evidence.transactionSize)),
          data: range(vaultData),
          cu: ops.length ? `${Math.min(...cu)} / ${median(cu)} / ${Math.max(...cu)}` : "—",
          programMs: ops.length ? `${median(programMs)} (${range(programMs)})` : "—",
          sppMs: ops.length ? `${median(sppMs)} (${range(sppMs)})` : "—",
          fee: range(ops.map((op) => op.evidence.fee)),
        };
      });
      for (const row of costRows) expect(row.n, row.name).toBeGreaterThan(0);

      // Build the program a second time from clean, in its own target directory.
      const deployed = join(VAULT_DIR, "target", "deploy", "vault_program.so");
      const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
      const first = await sha(deployed);
      const targetDir = await mkdtemp(join(tmpdir(), "b2-m3-rebuild-"));
      run.tempDirs.push(targetDir);
      const outDir = join(targetDir, "deploy");
      const started = performance.now();
      const rebuild = await cargo(
        ["build-sbf", "--tools-version", "v1.54", "--manifest-path", "program/Cargo.toml", "--sbf-out-dir", outDir, "--", "--features", "bpf-entrypoint,test-keys"],
        { env: { CARGO_TARGET_DIR: join(targetDir, "target") } },
      );
      const rebuildSeconds = Math.round((performance.now() - started) / 1000);
      if (!rebuild.ok) throw new Error(`the clean rebuild failed: ${sanitize(rebuild.output).slice(-1500)}`);
      const compiledCrates = (rebuild.output.match(/^\s*Compiling /gm) ?? []).length;
      expect(compiledCrates, "the second build starts from an empty target directory").toBeGreaterThan(10);
      const second = await sha(join(outDir, "vault_program.so"));
      const sizes = { first: (await stat(deployed)).size, second: (await stat(join(outDir, "vault_program.so"))).size };
      const build = {
        first: { path: "programs/vault/target/deploy/vault_program.so (scripts/build-vault.sh)", sha256: first, bytes: sizes.first },
        second: { path: "clean CARGO_TARGET_DIR in a temporary directory", sha256: second, bytes: sizes.second, seconds: rebuildSeconds, cratesCompiled: compiledCrates },
        identical: first === second,
        command: "cargo build-sbf --tools-version v1.54 --manifest-path program/Cargo.toml -- --features bpf-entrypoint,test-keys",
        toolchain: "Rust 1.98.1 (rust-toolchain.toml), platform tools v1.54, Cargo.lock committed",
      };
      await writeFile(join(EVIDENCE_DIR, "build.json"), `${JSON.stringify({ costs: costRows, build }, null, 2)}\n`);
      run.report.section(
        "Test 11: costs and reproducibility",
        [
          "| Instruction | n | Tx bytes | Vault ix data bytes | CU min / median / max | Program proof ms, median (range) | Privacy proof ms, median (range) | Fee (lamports) |",
          "|-------------|---|----------|---------------------|-----------------------|----------------------------------|----------------------------------|----------------|",
          ...costRows.map((row) => `| ${row.name} | ${row.n} | ${row.bytes} | ${row.data} | ${row.cu} | ${row.programMs} | ${row.sppMs} | ${row.fee} |`),
          "",
          "Program proofs are Xark Groth16 proofs made natively by `vault-prover`; privacy proofs come from the local Go prover. Every proof stays on this machine.",
          "",
          `Reproducibility: the deployed build (\`scripts/build-vault.sh\`) has sha256 \`${first}\` (${sizes.first} bytes); a clean build in a fresh target directory (${compiledCrates} crates compiled, ${rebuildSeconds} s) has \`${second}\` (${sizes.second} bytes): ${first === second ? "**identical**" : "**different**"}.`,
        ].join("\n"),
      );
      return {
        actual:
          costRows.map((row) => `${row.name}: ${row.bytes} B, CU ${row.cu}, program proof ${row.programMs} ms, privacy proof ${row.sppMs} ms`).join("; ") +
          `. Two builds: ${first === second ? "identical" : "different"} sha256 (${first.slice(0, 16)}…${first === second ? "" : ` vs ${second.slice(0, 16)}…`}).`,
        signatures: [],
        leakage: "Fees and compute units are public and vary within each kind only with tree position and PDA bump search.",
      };
    });
  });

  it("4 · no addresses in any transfer; no viewing key in more than one output", { timeout: 600_000 }, async () => {
    await run.report.run("4", async () => {
      const transfers = run.ops.filter((op) => op.kind === "transfer");
      expect(transfers.length).toBeGreaterThan(20);
      // Every key of every participant, main and one-time, up to the highest index used plus the gap limit.
      const maxIndex = Math.max(...run.wallets.flatMap((wallet) => wallet.usedIndices())) + VAULT_GAP_LIMIT;
      const needles = new Map<string, string>();
      const viewingKeys = new Map<string, { actor: Actor; index: number }>();
      for (const actor of ACTORS) {
        const keys = await B2Keys.fromMnemonic(run.m[actor]);
        try {
          for (let index = 0; index <= maxIndex; index++) {
            const keypair = index === 0 ? keys.mainKeypair() : keys.receiveKeypair(index);
            const name = index === 0 ? `${actor} main` : `${actor} one-time i=${index}`;
            needles.set(hex(new Uint8Array(addressEncoder.encode(keys.solanaAddress(index)))), `${name} address / signing key`);
            needles.set(hex(keypair.nullifierPublicKey()), `${name} nullifier key`);
            needles.set(hex(keypair.ownerHash()), `${name} owner hash`);
            viewingKeys.set(hex(keypair.viewingPublicKey().toBytes()), { actor, index });
          }
        } finally {
          keys.destroy();
        }
      }
      const found: string[] = [];
      for (const op of transfers) {
        const entry = op.evidence;
        expect(entry.signers, entry.label).toEqual([run.sponsor.address]);
        expect((entry.message as { header: { numRequiredSignatures: number } }).header.numRequiredSignatures, entry.label).toBe(1);
        const bytes = rawBytes(entry);
        const windows = new Set<string>();
        for (let start = 0; start + 32 <= bytes.length; start++) windows.add(hex(bytes.subarray(start, start + 32)));
        for (const [needle, name] of needles) if (windows.has(needle)) found.push(`${entry.label}: ${name}`);
        for (const tag of ownerTags(entry)) expect(tag, `${entry.label} owner tag`).toBe(run.vaultTag);
      }
      expect(found, "participant keys in transfer bytes").toEqual([]);

      // Viewing keys across every output of the run. A vault output shows a
      // fresh one-time key, which is no participant's own; every other output
      // shows its owner's key.
      const counts = new Map<string, number>();
      let confidentialOutputs = 0;
      let vaultOutputs = 0;
      let unmatched = 0;
      const staticInVault: string[] = [];
      for (const entry of run.recorder.entries) {
        for (const output of entry.shielded.flatMap((event) => event.outputs)) {
          if (output.viewingKey === null) continue;
          confidentialOutputs++;
          counts.set(output.viewingKey, (counts.get(output.viewingKey) ?? 0) + 1);
          if (output.ownerTag === run.vaultTag) {
            vaultOutputs++;
            const owner = viewingKeys.get(output.viewingKey);
            if (owner) staticInVault.push(`${entry.label}: ${owner.actor} i=${owner.index}`);
          } else if (!viewingKeys.has(output.viewingKey)) unmatched++;
        }
      }
      const repeated: string[] = [];
      const mainAppearances: string[] = [];
      let oneTimeKeys = 0;
      let vaultKeys = 0;
      for (const [key, count] of counts) {
        const owner = viewingKeys.get(key);
        if (!owner) {
          vaultKeys++;
          if (count !== 1) repeated.push(`one-time key ${key.slice(0, 16)}…: ${count} outputs`);
          continue;
        }
        if (owner.index === 0) {
          mainAppearances.push(`${owner.actor} main: ${count}`);
          continue;
        }
        oneTimeKeys++;
        if (count !== 1) repeated.push(`${owner.actor} i=${owner.index}: ${count} outputs`);
      }
      expect(staticInVault, "vault outputs showing a participant's own viewing key").toEqual([]);
      expect(repeated, "viewing keys in more than one output").toEqual([]);
      expect(unmatched, "non-vault outputs whose viewing key belongs to no participant").toBe(0);
      return {
        actual:
          `${transfers.length} transfers: each has exactly 1 required signature, the sponsor's, and only vault-PDA owner tags. Their raw bytes were searched for ${needles.size} 32-byte values ` +
          `(address = signing key, nullifier key and owner hash of every participant's main key and one-time keys i=1..${maxIndex}): none found. ` +
          `Across all ${run.recorder.entries.length} transactions of the run, ${confidentialOutputs} confidential outputs carry ${counts.size} distinct viewing keys. ` +
          `All ${vaultOutputs} vault outputs show a one-time key that is no participant's own (${vaultKeys} distinct, each in one output); request and change keys never appear, and each of the ${oneTimeKeys} payout and one-time-note keys (i ≥ 1) appears in exactly one output. Main keys (i = 0) are the depositors' public identities: each vault deposit's change goes to the depositor's main key (${mainAppearances.join(", ")} outputs).`,
        signatures: transfers.slice(0, 3).map((op) => ref(op.evidence)),
        leakage: "A transfer shows the sponsor, the vault PDA (twice, as owner tag), two fresh one-time viewing keys with their R values and one or two nullifiers. Nothing ties it to a participant.",
      };
    });
  });
});

/**
 * Alice's script: what she can learn from her deposit's private view plus
 * public data. She knows her vault UTXO's hash and blinding, her change's
 * blinding, and the blinding seed of her deposit.
 */
async function depositorScript(view: DepositorView, depositSignature: string, releaseSignature: string) {
  const client = run.conn.client;
  const nullifierKey = ProgramOwner.nullifierKey();
  const steps: string[] = [];
  try {
    const own = nullifierKey.nullifier(view.utxoHash as never, view.blinding as never);
    const spentBy = (await client.getShieldedTransactionsByNullifiers({ nullifiers: [bytes32(own)], limit: 10 })).data.flatMap((item) => item.events);
    const spender = spentBy[0];
    steps.push(`Her deposit's nullifier (computable: a vault UTXO's nullifier secret is 0) was published by ${spender ? `\`${spender.txSignature.slice(0, 8)}…\`` : "nothing"}: the transaction that spent her deposit.`);
    if (!spender) return { spender: undefined, singledOut: false, computedNullifierHits: [] as string[], attempts: 0, transferOutputs: 0, releaseCandidates: 0, remainingCandidates: 0, steps, evidence: { steps } };
    const outputs = spender.outputSlots.map((slot) => ({ hash: new Uint8Array(slot.outputContext.hash), leafIndex: Number(slot.outputContext.leafIndex) }));
    const firstNullifier = bytes32(new Uint8Array(spender.nullifiers[0]!));
    const zero = bytes32(new Uint8Array(32));
    const seeds = [bytes32(view.blindingSeed), zero, bytes32(own), bytes32(view.blinding)];
    const blindings: Uint8Array[] = [view.blinding, view.changeBlinding, view.blindingSeed, zero, own, firstNullifier];
    for (const seed of seeds) {
      const derived = outputBlindingSeed(firstNullifier, seed);
      for (let index = 0; index < outputs.length; index++) blindings.push(transactOutputBlinding(firstNullifier, derived, index));
    }
    const candidates = outputs.flatMap((output) => blindings.map((blinding) => nullifierKey.nullifier(output.hash as never, bytes32(blinding) as never)));
    steps.push(`The spender created ${outputs.length} vault outputs (leaves ${outputs.map((output) => output.leafIndex).join(", ")}). She tried ${candidates.length} nullifiers for them: every blinding she knows, and the SDK's output-blinding derivation from the spender's first nullifier with each seed she knows.`);
    const hits: string[] = [];
    for (let start = 0; start < candidates.length; start += 100) {
      const page = await client.getShieldedTransactionsByNullifiers({ nullifiers: candidates.slice(start, start + 100).map((value) => bytes32(value)), limit: 100 });
      for (const event of page.data.flatMap((item) => item.events)) hits.push(event.txSignature);
    }
    const release = (await client.getShieldedTransactionsBySignature(releaseSignature as Signature)).transactions.flatMap(({ transaction }) => transaction.nullifiers.map((value) => hex(new Uint8Array(value))));
    const candidateSet = new Set(candidates.map((value) => hex(new Uint8Array(value))));
    const releaseMatched = release.some((nullifier) => candidateSet.has(nullifier));
    steps.push(`Photon knows none of them (${hits.length} hits), and none equals the release's nullifier (${releaseMatched ? "**match**" : "no match"}): she cannot compute the nullifier of Bob's new outputs, so she cannot recognize their spend.`);
    const observation = await observeVaultSpend(run.conn, { vaultProgramId: VAULT_PROGRAM_ID, vaultTag: run.vaultTag, signature: releaseSignature });
    const publicCandidates = observation.utxos.filter((utxo) => utxo.status === "candidate");
    const ownDeposit = publicCandidates.filter((utxo) => utxo.signature === depositSignature);
    const remaining = publicCandidates.length - ownDeposit.length;
    const transferLeaves = new Set(outputs.map((output) => output.leafIndex));
    steps.push(
      `For the release, the public candidate set has ${publicCandidates.length} vault UTXOs; she can drop her own deposit (she knows it was spent before), leaving ${remaining}, of which ${publicCandidates.filter((utxo) => transferLeaves.has(utxo.leafIndex)).length} are the spender's outputs. ` +
        "Nothing distinguishes those two from the others but timing.",
    );
    return {
      spender: spender.txSignature,
      singledOut: releaseMatched || remaining <= 1,
      computedNullifierHits: [...new Set([...hits, ...(releaseMatched ? [releaseSignature] : [])])],
      attempts: candidates.length,
      transferOutputs: outputs.length,
      releaseCandidates: publicCandidates.length,
      remainingCandidates: remaining,
      steps,
      evidence: {
        depositSignature,
        releaseSignature,
        spender: spender.txSignature,
        spenderOutputLeaves: outputs.map((output) => output.leafIndex),
        nullifierCandidatesTried: candidates.length,
        photonHits: hits,
        releaseNullifierMatched: releaseMatched,
        releaseCandidates: publicCandidates.map((utxo) => ({ leafIndex: utxo.leafIndex, createdBy: utxo.createdBy, signature: utxo.signature })),
        remainingAfterOwnDeposit: remaining,
        steps,
      },
    };
  } finally {
    nullifierKey.destroy();
  }
}

const NOTES: readonly string[] = [
  "Transfer: spends 1 or 2 vault UTXOs (circuits transfer1 and transfer2) and creates exactly two vault UTXOs, payment then change, both owned by the vault PDA. The circuit pours every input into the change, moves the payment out of it, and requires the change to equal the declared amount, so the outputs can never exceed the inputs. Each input is spent with its own secret; the inputs must differ and be owned by the vault.",
  "Release: spends one vault UTXO and creates exactly two outputs: the payout (a token UTXO for a one-time key) and the change (a vault UTXO), also when the change is zero. The payout must be positive.",
  "Viewing keys are not part of a UTXO's commitment; they only choose whom the payload is encrypted to. vault-prover registers no address for the vault owner and builds with the change key's vault address as sender, so both vault outputs first resolve to the change key; it then points each vault output at its own one-time key (milestone 5) before encryption. Output hashes, and so both proofs, are unchanged by this.",
  "Wallet rules: every index a wallet hands out (vault or M1 request, change, payout) is used once; a second request at a used index throws REQUEST_INDEX_USED, and paying a request the same wallet already paid throws REQUEST_ALREADY_PAID (since milestone 5 no output shows a request's viewing key, so only the payer knows). Change and payouts take the wallet's next unused index. A wallet restored from the mnemonic alone does not know requests that were issued but never paid (they leave no trace on chain), so it may hand such an index out again; the state store keeps them otherwise.",
  "Deposits from the main wallet to the wallet's own vault request are now allowed: entering the vault is how Alice funds a transfer. The deposit shows her main wallet and a one-time viewing key, which appears nowhere else; the vault UTXO is the PDA's, and her later transfer is not linkable to it by the public.",
  "A deposit's change is a real output even when zero: only trailing token outputs may be dropped, and the vault output follows the change. The deposit circuit now states it (`with_zero_output`); its verifying key is unchanged.",
  "Production rules in the program: a vault-bump argument checked against the PDA it derives (constant VAULT_PDA), exact account counts for each instruction, the tree (both input and output) fixed to tree 0, the privacy program ID checked before CPI, only the expected signers (sponsor; for a deposit, the depositor), one tree context and no public leg. The verifying keys come only from `test-keys` or `ceremony-keys`; the latter fails to compile until ceremony keys exist.",
];
