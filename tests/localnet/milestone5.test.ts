import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createTransactionMessage,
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
import { initializePoseidon } from "@heliuslabs/spr";
import { ViewingKey, bytes32, poseidon } from "@heliuslabs/spr/keypair";
import { decodeOutputData } from "@heliuslabs/spr/transaction";
import type { TransactInstructionData } from "@heliuslabs/spr/interface";
import {
  B2Keys,
  B2Wallet,
  DEFAULT_VAULT_CONFIG,
  REQUEST_PREFIX,
  VAULT_ADDRESS_SECRET_LABEL,
  VAULT_ADDRESS_VIEW_LABEL,
  VAULT_PROGRAM_ID,
  callVaultHelper,
  connect,
  decodeVaultAddress,
  decodeVaultRequest,
  endpointsFromEnv,
  generateMnemonic,
  scanVault,
  sendPreparedVault,
  vaultAuthority,
  vaultTransferInstruction,
  type B2Connection,
  type FoundVaultUtxo,
  type NetworkRequest,
  type PreparedWalletTransfer,
  type VaultBuilt,
} from "b2-core";
import { countingSigner, freshMnemonics, type CountingSigner, type RunMnemonics } from "../helpers/actors.js";
import { airdrop, depositToMain } from "../helpers/chain.js";
import { isRegistryRead } from "../helpers/registry-read.js";
import { EvidenceRecorder, rawBytes, type Evidence } from "../helpers/evidence.js";
import { branded, collectLabels } from "../helpers/labels.js";
import { programFailure, refusal, sanitize } from "../helpers/refusal.js";
import { Blocked, Report, type SignatureRef } from "../helpers/report.js";

const ROOT = new URL("../..", import.meta.url).pathname;
const VAULT_DIR = join(ROOT, "programs", "vault");
const EVIDENCE_DIR = join(ROOT, "evidence", "m5");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");
const SHIELDED_POOL = "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW";

const SOL = 1_000_000_000n;
const MILLI = 1_000_000n;
const WINDOW = 16;
const RARE = 0.1;
const MIN_VARYING = 4;
const ALPHA = 0.001;
const OTHER_ADDRESSES = 12;
const PAYMENTS_PER_SENDER_TO_A = 4;
const TAG_CLAIM = 0x766c_7463_6c61_696dn;
/** Milestone 3's one-input transfer, for comparison. */
const M3_TRANSFER = { bytes: 1194, computeUnits: 240_000 };

const base58 = { encode: (bytes: Uint8Array) => getBase58Decoder().decode(bytes), decode: (text: string) => new Uint8Array(getBase58Encoder().encode(text)) };
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const sol = (lamports: bigint): string => `${Number(lamports) / Number(SOL)} SOL`;

type Actor = "alice" | "bob" | "carol" | "dave" | "erin" | "frank";
const SENDERS = ["bob", "carol", "dave"] as const;
type OpKind = "deposit" | "transfer" | "release";

interface Op {
  readonly test: string;
  readonly kind: OpKind;
  readonly evidence: Evidence;
  readonly built: VaultBuilt | undefined;
}

interface Payment {
  readonly sender: Actor;
  /** "A", or the name of the other address. */
  readonly payee: string;
  readonly amount: bigint;
  readonly evidence: Evidence;
  readonly built: VaultBuilt;
}

interface Run {
  conn: B2Connection;
  requests: NetworkRequest[];
  sponsor: CountingSigner;
  m: RunMnemonics;
  others: { name: string; mnemonic: string; address: string }[];
  recorder: EvidenceRecorder;
  report: Report;
  wallets: B2Wallet[];
  live: Partial<Record<Actor, B2Wallet>>;
  ops: Op[];
  payments: Payment[];
  vaultTag: Address;
  addresses: Map<string, string>;
  a?: { address: string; viewingPublicKey: Uint8Array; claim: Uint8Array; wallet: B2Wallet; payments: FoundVaultUtxo[] };
}

let run: Run;

async function open(mnemonic: string, connection: B2Connection = run.conn): Promise<B2Wallet> {
  const wallet = await B2Wallet.open({ mnemonic, connection, sponsor: run.sponsor.signer });
  run.wallets.push(wallet);
  return wallet;
}

async function live(actor: Actor): Promise<B2Wallet> {
  if (!run.live[actor]) {
    run.live[actor] = await open(run.m[actor]);
    run.recorder.annotate(run.live[actor].mainAddress, `${actor} main (i=0)`);
  }
  return run.live[actor];
}

async function logged(): Promise<{ conn: B2Connection; log: NetworkRequest[] }> {
  const log: NetworkRequest[] = [];
  const conn = await connect({
    endpoints: endpointsFromEnv(),
    onRequest: (entry) => {
      log.push(entry);
      run.requests.push(entry);
    },
  });
  return { conn, log };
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

async function record(test: string, kind: OpKind, label: string, sent: { signature: Signature; built: VaultBuilt }): Promise<Evidence> {
  const evidence = await capture(sent.signature, test, label);
  expect(evidence.err, label).toBeNull();
  run.ops.push({ test, kind, evidence, built: sent.built });
  return evidence;
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

const amounts = (utxos: readonly FoundVaultUtxo[]) => utxos.map((utxo) => utxo.amount).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** Sends without preflight, so a refused transaction lands on chain as failed. */
async function sendUnchecked(instruction: Instruction): Promise<{ signature: Signature; landed: boolean; included: boolean }> {
  const rpc = run.conn.client.solanaRpc;
  const { value: lifetime } = await rpc.getLatestBlockhash().send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 1 }),
      (draft) => setTransactionMessageFeePayerSigner(run.sponsor.signer, draft),
      (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
      (draft) => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 }, draft),
      (draft) => appendTransactionMessageInstructions([instruction], draft),
    ),
  );
  assertIsTransactionWithBlockhashLifetime(signed);
  const signature = getSignatureFromTransaction(signed);
  await sendTransactionWithoutConfirmingFactory({ rpc })(signed, { commitment: "confirmed", skipPreflight: true });
  for (let attempt = 0; attempt < 80; attempt++) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0];
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return { signature, landed: status.err === null, included: true };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return { signature, landed: false, included: false };
}

/** Every encoding a byte value could take in a request body. */
function encodings(bytes: Uint8Array): string[] {
  const out = [hex(bytes), base58.encode(bytes), Buffer.from(bytes).toString("base64"), `[${[...bytes].join(",")}]`];
  if (bytes.length === 32) out.push(BigInt(`0x${hex(bytes)}`).toString());
  return out;
}

function findKey(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findKey(entry, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    if (key in value) return (value as Record<string, unknown>)[key];
    for (const entry of Object.values(value)) {
      const found = findKey(entry, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

/** Bytes of the blockhash and every signature, found by value. */
function maskOf(entry: Evidence, bytes: Uint8Array): Uint8Array {
  const masked = new Uint8Array(bytes.length);
  const buffer = Buffer.from(bytes);
  for (const needle of [base58.decode((entry.message as { recentBlockhash: string }).recentBlockhash), ...entry.signatures.map((signature) => base58.decode(signature))]) {
    for (let at = buffer.indexOf(needle); at >= 0; at = buffer.indexOf(needle, at + 1)) masked.fill(1, at, at + needle.length);
  }
  return masked;
}

function windowStarts(bytes: Uint8Array, masked: Uint8Array): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (let start = 0; start + WINDOW <= bytes.length; start++) {
    if (masked.subarray(start, start + WINDOW).some((flag) => flag === 1)) continue;
    const key = hex(bytes.subarray(start, start + WINDOW));
    map.set(key, [...(map.get(key) ?? []), start]);
  }
  return map;
}

/** P(X >= k) for X ~ Binomial(n, p). */
function binomialTail(k: number, n: number, p: number): number {
  if (k <= 0) return 1;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  const logChoose = (m: number, x: number) => {
    let total = 0;
    for (let i = 1; i <= x; i++) total += Math.log(m - x + i) - Math.log(i);
    return total;
  };
  let sum = 0;
  for (let x = k; x <= n; x++) sum += Math.exp(logChoose(n, x) + x * Math.log(p) + (n - x) * Math.log(1 - p));
  return Math.min(1, sum);
}

interface PairTx {
  readonly signature: string;
  readonly bytes: Uint8Array;
  readonly masked: Uint8Array;
}

interface PairResult {
  readonly k: number;
  readonly n: number;
  readonly links: number;
  readonly gate1: { a: string; b: string; window: string; varying: number }[];
  readonly shared: { a: string; b: string; windows: { window: string; varying: number }[] }[];
}

/**
 * Milestone 4's two gates on pairs of payment transactions. Rarity and fixed
 * structure come from the whole population of vault transactions.
 */
function pairAnalysis(population: readonly PairTx[]) {
  const starts = new Map(population.map((tx) => [tx.signature, windowStarts(tx.bytes, tx.masked)]));
  const counts = new Map<string, number>();
  for (const map of starts.values()) for (const key of map.keys()) counts.set(key, (counts.get(key) ?? 0) + 1);
  const threshold = RARE * population.length;
  const varyingOf = (bytes: Uint8Array, map: Map<string, number[]>) => {
    const flags = new Uint8Array(bytes.length).fill(1);
    for (const [key, offsets] of map) if ((counts.get(key) ?? 0) >= threshold) for (const offset of offsets) flags.fill(0, offset, offset + WINDOW);
    return flags;
  };
  const pairs = (list: readonly (readonly [PairTx, PairTx])[]): PairResult => {
    const result: PairResult = { k: 0, n: 0, links: 0, gate1: [], shared: [] };
    let k = 0;
    let links = 0;
    for (const [a, b] of list) {
      const mapA = starts.get(a.signature) && a.bytes === population.find((tx) => tx.signature === a.signature)?.bytes ? starts.get(a.signature)! : windowStarts(a.bytes, a.masked);
      const mapB = starts.get(b.signature) && b.bytes === population.find((tx) => tx.signature === b.signature)?.bytes ? starts.get(b.signature)! : windowStarts(b.bytes, b.masked);
      const shared = [...mapA.keys()].filter((key) => mapB.has(key) && (counts.get(key) ?? 0) < threshold);
      if (shared.length === 0) continue;
      k++;
      links += shared.length;
      const flags = varyingOf(a.bytes, mapA);
      const windows = shared.map((window) => ({ window, varying: Math.max(...mapA.get(window)!.map((offset) => flags.subarray(offset, offset + WINDOW).reduce((sum, flag) => sum + flag, 0))) }));
      result.shared.push({ a: a.signature, b: b.signature, windows });
      for (const window of windows) if (window.varying >= MIN_VARYING) result.gate1.push({ a: a.signature, b: b.signature, ...window });
    }
    return { ...result, k, n: list.length, links };
  };
  return { threshold, pairs };
}

describe("b2-core milestone 5 on localnet: reusable private address", () => {
  beforeAll(async () => {
    const requests: NetworkRequest[] = [];
    const conn = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => requests.push(entry) });
    const recorder = new EvidenceRecorder(conn, EVIDENCE_DIR);
    await recorder.reset();
    const report = new Report({ evidenceLink: "evidence/m5", heading: "###" });
    const vault = await vaultAuthority(VAULT_PROGRAM_ID);
    run = {
      conn,
      requests,
      sponsor: await countingSigner(),
      m: freshMnemonics(),
      others: [],
      recorder,
      report,
      wallets: [],
      live: {},
      ops: [],
      payments: [],
      vaultTag: vault.pda,
      addresses: new Map(),
    };
    for (let index = 0; index < OTHER_ADDRESSES; index++) run.others.push({ name: `other${index + 1}`, mnemonic: generateMnemonic(), address: "" });

    report.plan("1", "Regression", "Every milestone 1 to 4 test passes; old tests changed only where they asserted that an output shows the request's own viewing key.");
    report.plan("2", "Address", "Encode and decode round trip; the same seed gives the same address, two seeds different ones; a wrong version, length or checksum is refused.");
    report.plan("3", "Many payers", "Three senders each pay address A four times (12 payments, different amounts) and make 12 payments to 12 other addresses. A fresh wallet from A's seed finds exactly its 12 with the right amounts, then spends them: single-input transfers, a two-input transfer, a release. All land; the final balance is right.");
    report.plan("4", "Nothing static on chain", "No transaction of the run contains V, V's x coordinate, C or the address string, nor any 16-byte window of them; all R values and all clear viewing-key fields are pairwise different.");
    report.plan("5", "Linkage scan", "Milestone 4's two gates on payment pairs: same-address pairs against different-address pairs. Gate 1: zero shared rare windows with 4+ varying bytes. Gate 2: P(X ≥ k | n, p0) ≥ 0.001. Both controls caught. Same-sender pairs recorded.");
    report.plan("6", "Forged payments", "(a) an output to A's one-time key with the sender's own claim, (b) an output whose decrypted fields do not match its commitment, (c) a zero-value output with A's claim: (a) and (b) ignored and never in the balance, (c) adds zero and is not a payment; the sender spends (a) back, A cannot.");
    report.plan("7", "Relayer tampering", "One payment, after both proofs: R changed, the clear viewing-key field changed, the two outputs' R values swapped. Each refused on chain; STOP if one lands.");
    report.plan("8", "Recovery", "All wallet state deleted, restored from the seed: same address, same 12 payments, same spent status. Every request is a vault-tag query or a chain-wide read and carries no V, C, R, one-time key, nullifier, UTXO hash or leaf index of the wallet.");
    report.plan("9", "Isolation", "A wallet with a different seed finds nothing; the keys of a version-2 request cannot open a payment made to an address.");
    report.plan("10", "Labels", "Milestone 4's label test passes with the new labels `vault/address/secret/v1`, `vault/address/view/v1`, `vault/onetime/v1`.");
    report.plan("11", "Costs (evidence)", "Size, compute units and proving time of a transfer next to milestone 3's (1,194 bytes, about 240k CU); scan time per 1,000 vault outputs; address string length.");

    await capture((await airdrop(conn, run.sponsor.address, 200n * SOL)).signature, "0", "airdrop-sponsor");
    recorder.annotate(run.sponsor.address, "sponsor");
    recorder.annotate(vault.pda, "vault PDA");
    recorder.annotate(VAULT_PROGRAM_ID, "vault program");
    recorder.annotate(SHIELDED_POOL, "shielded pool");
    recorder.annotate(conn.client.tree, "pool tree account");
  });

  afterAll(async () => {
    for (const wallet of run.wallets) wallet.destroy();
    await run.recorder.writeLegend();
    const rows = run.report.rows;
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const stop = rows.find((row) => row.status === "blocked" && /STOP/.test(row.actual));
    const header = [
      "## Milestone 5 · reusable private address",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"])}; evidence test ${statusOf(["11"])}. ` + (stop ? `STOP condition hit in test ${stop.id}.` : "No STOP condition was hit."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only; ${run.requests.length} requests from the TypeScript clients, ${run.requests.filter((entry) => !entry.loopback).length} non-loopback. ` +
        `Evidence: ${run.recorder.entries.length} transaction files in [\`evidence/m5/\`](evidence/m5/), with [\`linkage.json\`](evidence/m5/linkage.json), [\`tampering.json\`](evidence/m5/tampering.json), [\`recovery.json\`](evidence/m5/recovery.json), [\`costs.json\`](evidence/m5/costs.json) and the legend [\`legend.json\`](evidence/m5/legend.json).`,
    ].join("\n");
    run.report.environment("Address", "`b2:` + base58(3 || V (33) || C (32) || checksum); V = v·G on Curve25519 (the pool's X25519 viewing curve, `0x04 || u`), C = Poseidon(`vltclaim`, secret)");
    run.report.environment("Labels", "`vault/address/secret/v1`, `vault/address/view/v1`, `vault/onetime/v1`, `vault/secret/v1`, claim tag `vltclaim`");
    run.report.environment("One-time keys", "R = r·G, S = r·V, h = SHA-256(`vault/onetime/v1` || 0x04 || u(S)) mod n (little-endian), V' = V + h·G; R travels as a message per vault output in the pool's transact data and is a public input of the vault circuits");
    for (const note of NOTES) run.report.note(note);
    await run.report.write(SECTION_PATH, header);
  });

  it("1 · regression: milestones 1 to 4 pass in this run", { timeout: 120_000 }, async () => {
    await run.report.run("1", async () => {
      const started = Number(process.env["B2_RUN_STARTED"] ?? Number.NaN);
      if (!Number.isFinite(started)) throw new Error("B2_RUN_STARTED is unset: run the suite through vitest's global setup");
      const results: string[] = [];
      for (const milestone of ["1", "2", "3", "4"]) {
        const file = join(ROOT, "evidence", `m${milestone}`, "report-section.md");
        if ((await stat(file)).mtimeMs < started) throw new Error(`milestone ${milestone} did not run before milestone 5 in this process; run \`pnpm test:local\``);
        const statuses = [...(await readFile(file, "utf8")).matchAll(/^\| (\d+) \| [^|]+ \|.*\| \*\*(pass|fail|blocked)\*\* \|/gm)].map((match) => ({ id: match[1]!, status: match[2]! }));
        expect(statuses.length, `milestone ${milestone} rows`).toBeGreaterThan(0);
        for (const entry of statuses) expect(entry.status, `milestone ${milestone} test ${entry.id}`).toBe("pass");
        results.push(`milestone ${milestone}: ${statuses.length}/${statuses.length} pass`);
      }
      const rust = join(VAULT_DIR, "target", "results", "vault-rust.json");
      if ((await stat(rust).then((entry) => entry.mtimeMs, () => 0)) < started) throw new Error("milestone 2's Rust end-to-end test did not pass in this run");
      results.push("milestone 2 Rust end-to-end: pass");
      // The circuits changed (R is a public input), so the verifying keys and the program build are new.
      const build = JSON.parse(await readFile(join(ROOT, "evidence", "m3", "build.json"), "utf8")) as { build: { first: { sha256: string }; identical: boolean } };
      expect(build.build.identical, "two builds of the program are identical").toBe(true);
      const keys: string[] = [];
      for (const circuit of ["deposit", "release", "transfer1", "transfer2"]) {
        keys.push(`${circuit} \`${createHash("sha256").update(await readFile(join(VAULT_DIR, "target", "zk", "vault-program", circuit, "vk.bin"))).digest("hex").slice(0, 16)}…\``);
      }
      run.report.section(
        "Build",
        [
          `Program build (milestone 3 test 11, this run): sha256 \`${build.build.first.sha256}\`; a clean rebuild gave the identical hash.`,
          `Verifying keys, regenerated by \`zolana zk compile --test --skip-wasm\` (sha256 of vk.bin): ${keys.join(", ")}.`,
        ].join("\n\n"),
      );
      return {
        actual: `${results.join("; ")}. Every vault output in these runs carries a one-time key; the old tests changed are listed in the notes. Program build sha256 \`${build.build.first.sha256.slice(0, 16)}…\`, reproduced by a clean rebuild.`,
        signatures: [],
        leakage: "As recorded in the milestone 1 to 4 sections.",
      };
    });
  });

  it("2 · address encoding and derivation", { timeout: 120_000 }, async () => {
    await run.report.run("2", async () => {
      const first = await open(run.m.alice);
      const again = await open(run.m.alice);
      const other = await open(run.m.erin);
      const address = await first.address();
      expect(await again.address()).toBe(address);
      expect(await other.address()).not.toBe(address);
      const decoded = decodeVaultAddress(address);
      const key = await first.addressKey();
      expect(Buffer.from(decoded.viewingPublicKey.toBytes())).toEqual(Buffer.from(key.viewingPublicKey));
      expect(Buffer.from(decoded.claim)).toEqual(Buffer.from(key.claim));
      const payload = base58.decode(address.slice(REQUEST_PREFIX.length));
      const resign = (head: Uint8Array) => {
        const sum = createHash("sha256").update(createHash("sha256").update(head).digest()).digest().subarray(0, 4);
        return REQUEST_PREFIX + base58.encode(Buffer.concat([head, sum]));
      };
      const head = payload.subarray(0, payload.length - 4);
      const wrongVersion = new Uint8Array(head);
      wrongVersion[0] = 4;
      const refusals = {
        version: (await refusal(Promise.resolve().then(() => decodeVaultAddress(resign(wrongVersion))), run.recorder.roles)).code,
        length: (await refusal(Promise.resolve().then(() => decodeVaultAddress(resign(head.subarray(0, head.length - 1)))), run.recorder.roles)).code,
        checksum: (await refusal(Promise.resolve().then(() => decodeVaultAddress(address.slice(0, -1) + (address.endsWith("2") ? "3" : "2"))), run.recorder.roles)).code,
      };
      expect(refusals.version).toBe("REQUEST_UNSUPPORTED_VERSION");
      expect(refusals.length).toBe("REQUEST_BAD_LENGTH");
      expect(["REQUEST_BAD_CHECKSUM", "REQUEST_BAD_ENCODING"]).toContain(refusals.checksum);
      return {
        actual:
          `A ${address.length}-character address (version 3: V then C); round trip exact. The same seed gave the same address twice, another seed a different one. ` +
          `Refused: wrong version (${refusals.version}), wrong length (${refusals.length}), wrong checksum (${refusals.checksum}).`,
        signatures: [],
        leakage: "None (offline).",
      };
    });
  });

  it("10 · labels: no brand in any circuit constant or derivation label", { timeout: 120_000 }, async () => {
    await run.report.run("10", async () => {
      const labels = await collectLabels(ROOT);
      const texts = [...new Set(labels.map((label) => label.text))];
      expect(texts).toEqual(expect.arrayContaining(["vltclaim", "vault/secret/v1", "vault/address/secret/v1", "vault/address/view/v1", "vault/onetime/v1"]));
      expect(branded(labels)).toEqual([]);
      expect(VAULT_ADDRESS_SECRET_LABEL).toBe("vault/address/secret/v1");
      expect(VAULT_ADDRESS_VIEW_LABEL).toBe("vault/address/view/v1");
      // C really is Poseidon(vltclaim, secret) with the address secret.
      await initializePoseidon();
      const wallet = await open(run.m.alice);
      const key = await wallet.addressKey();
      const keys = await B2Keys.fromMnemonic(run.m.alice);
      try {
        const secret = keys.addressSecret();
        const field = (value: bigint) => Uint8Array.from(Buffer.from(value.toString(16).padStart(64, "0"), "hex"));
        expect(hex(key.claim)).toBe(hex(poseidon([field(TAG_CLAIM), secret])));
        secret.fill(0);
      } finally {
        keys.destroy();
      }
      return {
        actual: `${labels.length} labels found (${texts.map((text) => `\`${text}\``).join(", ")}); none contains a brand name. The address claim equals Poseidon(\`vltclaim\`, secret).`,
        signatures: [],
        leakage: "None (source and local checks).",
      };
    });
  });

  it("3 · many payers to one address", { timeout: 3_600_000 }, async () => {
    await run.report.run("3", async () => {
      const alice = await live("alice");
      const aAddress = await alice.address();
      const aKey = await alice.addressKey();
      run.addresses.set("A", aAddress);
      for (const other of run.others) {
        const wallet = await open(other.mnemonic);
        other.address = await wallet.address();
        run.addresses.set(other.name, other.address);
      }
      for (const sender of SENDERS) {
        await fund(sender, 4n * SOL);
        const wallet = await live(sender);
        const own = await wallet.address();
        run.addresses.set(sender, own);
        await record("3", "deposit", `${sender}-deposits-3-sol-to-own-address`, await wallet.vaultDeposit(own, 3n * SOL));
      }
      const expected: bigint[] = [];
      for (let round = 0; round < PAYMENTS_PER_SENDER_TO_A; round++) {
        for (const [position, sender] of SENDERS.entries()) {
          const wallet = await live(sender);
          const toA = MILLI * BigInt(20 + round * 7 + position * 3);
          const sent = await wallet.vaultTransfer(aAddress, toA);
          const evidence = await record("3", "transfer", `${sender}-pays-A-${round + 1}`, sent);
          run.payments.push({ sender, payee: "A", amount: toA, evidence, built: sent.built });
          expected.push(toA);
          const other = run.others[position * PAYMENTS_PER_SENDER_TO_A + round]!;
          const toOther = MILLI * BigInt(11 + round * 5 + position * 2);
          const sentOther = await wallet.vaultTransfer(other.address, toOther);
          const otherEvidence = await record("3", "transfer", `${sender}-pays-${other.name}`, sentOther);
          run.payments.push({ sender, payee: other.name, amount: toOther, evidence: otherEvidence, built: sentOther.built });
        }
      }

      // A fresh wallet from A's seed alone.
      const fresh = await open(run.m.alice, (await logged()).conn);
      const found = await fresh.addressPayments();
      expect(found).toHaveLength(expected.length);
      expect(amounts(found)).toEqual([...expected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
      const received = expected.reduce((sum, value) => sum + value, 0n);
      expect(await fresh.vaultBalance()).toBe(received);

      // Spend them: two single-input transfers, one two-input transfer, one release.
      const ordered = [...found].sort((a, b) => (a.amount > b.amount ? -1 : 1));
      const spends: { label: string; evidence: Evidence; spent: bigint }[] = [];
      const pay = async (label: string, inputs: FoundVaultUtxo[], to: string, amount: bigint) => {
        const sent = await fresh.vaultTransfer(to, amount, { inputs });
        spends.push({ label, evidence: await record("3", "transfer", label, sent), spent: amount });
        return sent;
      };
      await pay("A-pays-other1-single-input", [ordered[0]!], run.others[0]!.address, 15n * MILLI);
      await pay("A-pays-other2-single-input", [ordered[1]!], run.others[1]!.address, 12n * MILLI);
      const merge = await pay("A-pays-other3-two-inputs", [ordered[2]!, ordered[3]!], run.others[2]!.address, ordered[2]!.amount + ordered[3]!.amount - 5n * MILLI);
      expect(merge.built.vaultCircuit).toBe("transfer2");
      const release = await fresh.vaultRelease(ordered[4]!, { amount: 10n * MILLI });
      spends.push({ label: "A-releases-0.01", evidence: await record("3", "release", "A-releases-0.01", release), spent: 10n * MILLI });
      const spent = spends.reduce((sum, entry) => sum + entry.spent, 0n);
      const balance = await fresh.vaultBalance();
      expect(balance).toBe(received - spent);
      await fresh.sync([release.payout.index]);
      expect(fresh.balance(release.payout.index)).toBe(10n * MILLI);
      run.a = { address: aAddress, viewingPublicKey: aKey.viewingPublicKey, claim: aKey.claim, wallet: fresh, payments: await fresh.addressPayments() };
      return {
        actual:
          `${SENDERS.length} senders paid A ${expected.length} times (${expected.map(sol).join(", ")}) and 12 other addresses once each. A fresh wallet from A's seed found exactly ${found.length} payments, ${sol(received)} in total. ` +
          `It spent them in 2 single-input transfers, 1 two-input transfer (transfer2) and 1 release (0.01 SOL to one-time key i=${release.payout.index}); all landed. Vault balance now ${sol(balance)} = ${sol(received)} − ${sol(spent)}.`,
        signatures: [...run.payments.slice(0, 2).map((payment) => ref(payment.evidence)), ...spends.map((entry) => ref(entry.evidence))],
        leakage: "Each payment shows the sponsor, the vault PDA, two fresh one-time viewing keys, two R values and one nullifier; nothing names A or the sender.",
      };
    });
  });

  it("6 · forged payments", { timeout: 1_800_000 }, async () => {
    await run.report.run("6", async () => {
      const a = run.a!;
      const bob = await live("bob");
      const bobKey = await bob.addressKey();
      const before = await a.wallet.vaultBalance();
      const beforeAll = await a.wallet.vaultUtxos();
      const refs: SignatureRef[] = [];

      // (a) A's one-time key, the sender's own claim.
      const forgedClaim = await bob.prepareVaultTransfer(a.address, 21n * MILLI, { claimOverride: bobKey.claim });
      const sentA = await sendPreparedVault(run.conn, forgedClaim);
      refs.push(ref(await record("6", "transfer", "bob-pays-A-key-with-bob-claim", { signature: sentA.signature, built: forgedClaim.built })));
      // (b) decrypted fields that do not match the commitment.
      let forgedPayloadOutcome: string;
      let forgedPayloadHash: string | undefined;
      try {
        const forgedPayload = await bob.prepareVaultTransfer(a.address, 22n * MILLI, { forgePayload: true });
        const sentB = await sendPreparedVault(run.conn, forgedPayload);
        refs.push(ref(await record("6", "transfer", "bob-pays-A-with-a-mismatching-payload", { signature: sentB.signature, built: forgedPayload.built })));
        forgedPayloadHash = hex(forgedPayload.payment.utxoHash);
        forgedPayloadOutcome = "the chain accepted it (the pool does not check what a ciphertext decrypts to)";
      } catch (error) {
        forgedPayloadOutcome = `refused: ${sanitize(String(error)).slice(0, 200)}`;
      }
      // (c) zero value with A's claim.
      const zero = await bob.vaultTransfer(a.address, 0n);
      refs.push(ref(await record("6", "transfer", "bob-pays-A-zero", zero)));

      const after = await a.wallet.vaultUtxos();
      const fresh = after.filter((utxo) => !beforeAll.some((old) => hex(old.utxoHash) === hex(utxo.utxoHash)));
      const sawForgedClaim = after.some((utxo) => hex(utxo.utxoHash) === hex(forgedClaim.payment.utxoHash));
      const sawForgedPayload = forgedPayloadHash !== undefined && after.some((utxo) => hex(utxo.utxoHash) === forgedPayloadHash);
      const zeroFound = after.find((utxo) => hex(utxo.utxoHash) === hex(zero.payment.utxoHash));
      const payments = await a.wallet.addressPayments();
      expect(sawForgedClaim, "(a) ignored").toBe(false);
      expect(sawForgedPayload, "(b) ignored").toBe(false);
      expect(zeroFound?.amount, "(c) found with zero").toBe(0n);
      expect(payments.some((utxo) => hex(utxo.utxoHash) === hex(zero.payment.utxoHash)), "(c) not a payment").toBe(false);
      expect(await a.wallet.vaultBalance()).toBe(before);
      expect(fresh.map((utxo) => utxo.amount)).toEqual([0n]);

      // The sender spends (a) back; A cannot.
      const adopted = await bob.adoptCreatedOutput(forgedClaim, "payment", sentA.signature);
      const aTries = await refusal(a.wallet.prepareVaultTransfer(run.others[3]!.address, MILLI, { inputs: [{ ...adopted, source: "address", index: 0 }] }), run.recorder.roles);
      const back = await bob.vaultTransfer(run.others[3]!.address, 20n * MILLI, { inputs: [adopted] });
      refs.push(ref(await record("6", "transfer", "bob-spends-the-forged-output-back", back)));
      expect(aTries.refused).toBe(true);
      run.report.section(
        "Test 6: forged payments",
        [
          `- (a) An output to A's one-time key carrying Bob's claim landed (\`${sentA.signature.slice(0, 8)}…\`). A's wallet derived the one-time key, decrypted it, found a claim that is not C and ignored it. Bob, who built it, spent it back (\`${back.signature.slice(0, 8)}…\`); A's attempt was refused at ${aTries.stage} (${aTries.code}).`,
          `- (b) An output whose ciphertext was altered before proving, so it decrypts to an amount that does not recompute to its commitment: ${forgedPayloadOutcome}. A's wallet ignored it.`,
          `- (c) A zero-value output with A's claim: found with amount 0, not listed among A's payments, balance unchanged at ${sol(before)}.`,
        ].join("\n"),
      );
      return {
        actual: `(a) ignored by A, spent back by Bob, A refused at ${aTries.stage}; (b) ${forgedPayloadOutcome.split(" (")[0]}, ignored by A; (c) adds 0 and is not a payment. A's balance stays ${sol(before)}.`,
        signatures: refs,
        leakage: "A forger learns nothing about A beyond the address it was given; its forged outputs look like any payment.",
      };
    });
  });

  it("7 · relayer tampering with R and the one-time key", { timeout: 1_200_000 }, async () => {
    await run.report.run("7", async () => {
      const carol = await live("carol");
      const to = run.addresses.get("dave")!;
      const prepared: PreparedWalletTransfer = await carol.prepareVaultTransfer(to, 23n * MILLI);
      const rebuild = (transact: TransactInstructionData) =>
        vaultTransferInstruction({ programId: VAULT_PROGRAM_ID, conn: run.conn, sponsor: run.sponsor.signer, proof: prepared.programProof, transact });
      const original = prepared.transact;
      expect(original.messages).toHaveLength(2);
      const flip = (bytes: Uint8Array) => {
        const copy = new Uint8Array(bytes);
        copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 1;
        return copy;
      };
      const otherKey = (await (await live("erin")).addressKey()).viewingPublicKey;
      const payload = original.outputs[0]!.data!;
      const prefixAt = payload.length - decodeOutputData(payload).body.length;
      const cases: { field: string; transact: TransactInstructionData }[] = [
        { field: "R of the payment changed", transact: { ...original, messages: original.messages.map((message, index) => (index === 0 ? { ...message, data: flip(message.data) } : message)) } },
        {
          field: "clear viewing-key field of the payment changed",
          transact: {
            ...original,
            outputs: original.outputs.map((output, index) => {
              if (index !== 0) return output;
              const data = new Uint8Array(payload);
              data.set(otherKey, prefixAt);
              return { ...output, data };
            }),
          },
        },
        { field: "R values of the two outputs swapped", transact: { ...original, messages: [original.messages[1]!, original.messages[0]!] } },
      ];
      const rows: { field: string; landed: boolean; included: boolean; refusal: string; signature: string; file?: string }[] = [];
      for (const entry of cases) {
        const sent = await sendUnchecked(await rebuild(entry.transact));
        let detail = sent.included ? "" : "not included";
        let file: string | undefined;
        if (sent.included) {
          const evidence = await capture(sent.signature, "7", `tampered-${entry.field.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`);
          file = evidence.file;
          const failed = evidence.logs.find((line) => / failed: /.test(line));
          detail = sent.landed ? "**LANDED**" : sanitize(failed ? programFailure(failed, run.recorder.roles) : JSON.stringify(evidence.err)).slice(0, 200);
        }
        rows.push({ field: entry.field, landed: sent.landed, included: sent.included, refusal: detail, signature: sent.signature, ...(file ? { file } : {}) });
      }
      const control = await sendPreparedVault(run.conn, prepared);
      const controlEvidence = await record("7", "transfer", "control-carol-pays-dave", { signature: control.signature, built: prepared.built });
      await writeFile(join(EVIDENCE_DIR, "tampering.json"), `${JSON.stringify(rows, null, 2)}\n`);
      run.report.section(
        "Test 7: relayer tampering",
        [
          "| Field changed | Landed | Refused by |",
          "|---------------|--------|------------|",
          ...rows.map((row) => `| ${row.field} | ${row.landed ? "**yes**" : row.included ? "no (failed on chain)" : "no"} | ${row.file ? `[${row.refusal.replaceAll("|", "\\|")}](evidence/m5/${row.file})` : row.refusal} |`),
          "",
          `Control: the untampered payment \`${control.signature}\` landed.`,
        ].join("\n"),
      );
      const landed = rows.filter((row) => row.landed);
      if (landed.length > 0) throw new Blocked(`STOP: tampered payments landed, so these bytes are unbound: ${landed.map((row) => `${row.field} (${row.signature})`).join("; ")}`);
      for (const row of rows) expect(row.included, row.field).toBe(true);
      return {
        actual: rows.map((row) => `${row.field}: refused on chain (${row.refusal.replace(/^.*refused: /, "")})`).join("; ") + ". The untampered control landed.",
        signatures: [ref(controlEvidence)],
        leakage: "Failed transactions are public and cost the sponsor a fee; nothing moves.",
      };
    });
  });

  it("8 · recovery from the seed alone", { timeout: 1_200_000 }, async () => {
    await run.report.run("8", async () => {
      const a = run.a!;
      const before = await a.wallet.addressPayments();
      const beforeSpent = new Map(before.map((utxo) => [hex(utxo.utxoHash), utxo.spent]));
      const { conn, log } = await logged();
      const restored = await open(run.m.alice, conn);
      const recovery = await restored.recover();
      const address = await restored.address();
      const payments = recovery.vault.filter((utxo) => utxo.source === "address" && utxo.amount > 0n);
      expect(address).toBe(a.address);
      expect(payments).toHaveLength(12);
      expect(new Map(payments.map((utxo) => [hex(utxo.utxoHash), utxo.spent]))).toEqual(beforeSpent);

      const listing = new Set<string>();
      let before2: Signature | undefined;
      for (;;) {
        const page = await run.conn.client.solanaRpc.getSignaturesForAddress(run.conn.client.tree, { limit: 1000, ...(before2 ? { before: before2 } : {}) }).send();
        for (const entry of page) if (entry.err === null) listing.add(entry.signature);
        if (page.length < 1000) break;
        before2 = page.at(-1)!.signature;
      }
      const vaultTagForms = encodings(base58.decode(run.vaultTag));
      const kinds = log.map((request) => {
        let method = new URL(request.url).pathname;
        let params: unknown;
        try {
          const body = JSON.parse(request.body) as { method?: string; params?: unknown };
          if (body.method) method = body.method;
          params = body.params;
        } catch {
          params = undefined;
        }
        let kind = "other";
        if (method === "getShieldedTransactionsByTags") {
          const tags = strings(findKey(params, "tags"));
          kind = tags.length > 0 && tags.every((tag) => vaultTagForms.includes(tag)) ? "vault-tag query" : "other";
        } else if (method === "getSignaturesForAddress") kind = strings(params)[0] === run.conn.client.tree ? "chain-wide read" : "other";
        else if (method === "getShieldedTransactionsBySignature") kind = strings(params).some((value) => listing.has(value)) ? "chain-wide read" : "other";
        else if (isRegistryRead(method, params)) kind = "chain-wide read";
        else if (["getSlot", "getLatestBlockhash", "getHealth", "getVersion", "getEpochInfo", "getBlockHeight"].includes(method)) kind = "chain-wide read";
        return { request, method, kind };
      });
      const needles: { name: string; forms: string[] }[] = [
        { name: "V", forms: [...encodings(a.viewingPublicKey), ...encodings(a.viewingPublicKey.subarray(1))] },
        { name: "C", forms: encodings(a.claim) },
        { name: "address", forms: [a.address] },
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
      const leafParams = kinds.filter(({ request }) => /"leaf/i.test(request.body)).map(({ method }) => method);
      const other = kinds.filter((entry) => entry.kind === "other");
      const tally = new Map<string, number>();
      for (const entry of kinds) tally.set(`${entry.kind}: ${entry.method}`, (tally.get(`${entry.kind}: ${entry.method}`) ?? 0) + 1);
      await writeFile(join(EVIDENCE_DIR, "recovery.json"), `${JSON.stringify({ payments: payments.map((utxo) => ({ amount: utxo.amount.toString(), spent: utxo.spent })), tally: Object.fromEntries(tally), needles: needles.length, leaks, leafParams }, null, 2)}\n`);
      expect(other.map((entry) => entry.method)).toEqual([]);
      expect(leaks).toEqual([]);
      expect(leafParams).toEqual([]);
      return {
        actual:
          `Restored from the seed alone: the same address, the same 12 payments (${payments.filter((utxo) => utxo.spent).length} spent, ${payments.filter((utxo) => !utxo.spent).length} unspent, matching the live wallet). ` +
          `${log.length} requests: ${[...tally.entries()].map(([key, count]) => `${count} × ${key}`).join(", ")}; none carries any of ${needles.length} values of the wallet's.`,
        signatures: [],
        leakage: "To the indexer and RPC: that a client read the vault tag and the whole tree.",
      };
    });
  });

  it("9 · isolation", { timeout: 600_000 }, async () => {
    await run.report.run("9", async () => {
      const a = run.a!;
      const stranger = await open(run.m.frank, (await logged()).conn);
      const strangerRecovery = await stranger.recover();
      expect(strangerRecovery.vault).toEqual([]);
      expect(await stranger.addressPayments()).toEqual([]);

      // A version-2 request of A's: its keys open none of A's address payments.
      const alice = await live("alice");
      const request = await alice.issueVaultRequest();
      const keys = await B2Keys.fromMnemonic(run.m.alice);
      let opened = 0;
      try {
        const keypair = keys.receiveKeypair(request.index);
        const scan = await scanVault({
          conn: run.conn,
          config: DEFAULT_VAULT_CONFIG,
          keys: {
            keypair: (index) => keys.receiveKeypair(index),
            claim: async () => decodeVaultRequest(request.request).claim,
            address: undefined,
          },
          indices: [request.index],
        });
        opened = scan.utxos.length;
        void keypair;
      } finally {
        keys.destroy();
      }
      expect(opened).toBe(0);
      expect(a.payments.length).toBeGreaterThan(0);
      return {
        actual: `A wallet from another seed scanned all ${strangerRecovery.scannedThrough} indices and the address: nothing found. A's version-2 request at i=${request.index} opened ${opened} of the outputs on chain, including none of A's ${a.payments.length} address payments.`,
        signatures: [],
        leakage: "None.",
      };
    });
  });

  it("4 · nothing static on chain", { timeout: 600_000 }, async () => {
    await run.report.run("4", async () => {
      const entries = run.recorder.entries;
      const statics: { name: string; bytes: Uint8Array }[] = [];
      for (const [name, address] of run.addresses) {
        const decoded = decodeVaultAddress(address);
        const v = decoded.viewingPublicKey.toBytes();
        statics.push({ name: `${name} V`, bytes: v }, { name: `${name} V's x coordinate`, bytes: v.subarray(1) }, { name: `${name} C`, bytes: decoded.claim }, { name: `${name} address string`, bytes: new TextEncoder().encode(address) });
      }
      const windowsOf = (bytes: Uint8Array) => {
        const out = new Set<string>();
        for (let start = 0; start + WINDOW <= bytes.length; start++) out.add(hex(bytes.subarray(start, start + WINDOW)));
        return out;
      };
      const found: string[] = [];
      for (const entry of entries) {
        const raw = windowsOf(rawBytes(entry));
        for (const value of statics) if ([...windowsOf(value.bytes)].some((window) => raw.has(window))) found.push(`${entry.label}: ${value.name}`);
      }
      const landed = entries.filter((entry) => entry.err === null);
      const rValues = landed.flatMap((entry) => entry.shielded.flatMap((event) => event.messages.map((message) => message.data)));
      const clearKeys = landed.flatMap((entry) => entry.shielded.flatMap((event) => event.outputs.map((output) => output.viewingKey).filter((key): key is string => key !== null)));
      const repeated = (values: readonly string[]) => values.filter((value, index) => values.indexOf(value) !== index);
      expect(found).toEqual([]);
      expect(rValues.length).toBeGreaterThan(50);
      expect(repeated(rValues)).toEqual([]);
      expect(repeated(clearKeys)).toEqual([]);
      return {
        actual:
          `${entries.length} transactions (including the failed tampered ones) searched for ${statics.length} values (V, V's x coordinate, C and the address string of ${run.addresses.size} addresses) and every 16-byte window of them: none found. ` +
          `${rValues.length} R values and ${clearKeys.length} clear viewing-key fields in the ${landed.length} landed transactions: all pairwise different.`,
        signatures: [],
        leakage: "Every vault output shows a fresh one-time viewing key and a fresh R; nothing repeats per address.",
      };
    });
  });

  it("5 · linkage scan between payments to one address", { timeout: 1_200_000 }, async () => {
    await run.report.run("5", async () => {
      const population: PairTx[] = run.ops
        .filter((op) => op.evidence.err === null)
        .map((op) => ({ signature: op.evidence.signature, bytes: rawBytes(op.evidence), masked: maskOf(op.evidence, rawBytes(op.evidence)) }));
      const bySignature = new Map(population.map((tx) => [tx.signature, tx]));
      const payments = run.payments.map((payment) => ({ ...payment, tx: bySignature.get(payment.evidence.signature)! }));
      const toA = payments.filter((payment) => payment.payee === "A");
      const pairsOf = (filter: (x: (typeof payments)[number], y: (typeof payments)[number]) => boolean) => {
        const list: [PairTx, PairTx][] = [];
        for (let i = 0; i < payments.length; i++) for (let j = i + 1; j < payments.length; j++) if (filter(payments[i]!, payments[j]!)) list.push([payments[i]!.tx, payments[j]!.tx]);
        return list;
      };
      const same = pairsOf((x, y) => x.payee === "A" && y.payee === "A");
      const different = pairsOf((x, y) => x.payee !== y.payee);
      const sameSender = pairsOf((x, y) => x.sender === y.sender);
      const { threshold, pairs } = pairAnalysis(population);
      const test = pairs(same);
      const baseline = pairs(different);
      const p0 = baseline.k / baseline.n;
      const probability = binomialTail(test.k, test.n, p0);
      const senders = pairs(sameSender);

      // Control 1: V planted in copies of A's payments.
      const v = run.a!.viewingPublicKey;
      const planted = (tx: PairTx, at: number, value: Uint8Array): PairTx => {
        const bytes = new Uint8Array(tx.bytes);
        bytes.set(value, at);
        return { ...tx, bytes };
      };
      const vCopies = new Map(toA.map((payment) => [payment.tx.signature, planted(payment.tx, Math.floor(payment.tx.bytes.length / 2), v)]));
      const control1 = pairs(same.map(([x, y]) => [vCopies.get(x.signature)!, vCopies.get(y.signature)!] as const));
      // Control 2: in every third same-address pair, the second payment's commitment tail (the last
      // 2 bytes of its first vault output's hash, right before the fixed vault owner tag) copied from the first.
      const pda = Buffer.from(base58.decode(run.vaultTag));
      const evidenceOf = new Map<string, Evidence>(run.ops.map((op) => [op.evidence.signature, op.evidence]));
      const tailAt = (tx: PairTx) => {
        const evidence = evidenceOf.get(tx.signature)!;
        for (const output of evidence.shielded.flatMap((event) => event.outputs)) {
          if (output.ownerTag !== run.vaultTag) continue;
          const at = Buffer.from(tx.bytes).indexOf(Buffer.from(output.hash, "hex"));
          if (at >= 0 && tx.bytes[at + 32] === 0 && Buffer.from(tx.bytes.subarray(at + 33, at + 65)).equals(pda)) return at + 30;
        }
        return undefined;
      };
      let plantedPairs = 0;
      const control2 = pairs(
        same.map(([x, y], index) => {
          if (index % 3 !== 0) return [x, y] as const;
          const [mine, theirs] = [tailAt(y), tailAt(x)];
          if (mine === undefined || theirs === undefined) return [x, y] as const;
          plantedPairs++;
          return [x, planted(y, mine, x.bytes.subarray(theirs, theirs + 2))] as const;
        }),
      );
      const control2Probability = binomialTail(control2.k, control2.n, p0);
      const senderProbability = binomialTail(senders.k, senders.n, p0);
      await writeFile(
        join(EVIDENCE_DIR, "linkage.json"),
        `${JSON.stringify({ population: population.length, threshold, same: { ...test, probability }, different: baseline, p0, sameSender: { ...senders, probability: senderProbability }, control1: { gate1: control1.gate1.length, k: control1.k }, control2: { plantedPairs, k: control2.k, probability: control2Probability } }, null, 2)}\n`,
      );
      const row = (name: string, result: PairResult, p: number) => `| ${name} | ${result.n} | ${result.k} | ${result.gate1.length} | ${result.links} | ${p.toExponential(2)} |`;
      run.report.section(
        "Test 5: linkage scan",
        [
          `Population for rarity and fixed structure: the ${population.length} successful vault transactions of this suite (a window is rare under ${threshold.toFixed(1)} of them). Pairs are payments from test 3; p0 = ${p0.toFixed(4)} is the share of different-address pairs that share a rare window.`,
          "",
          "| Pairs | n | k (share a rare window) | Gate 1 windows | Rare shared windows | P(X ≥ k \\| n, p0) |",
          "|-------|---|-------------------------|----------------|---------------------|---------------------|",
          row("same address (test set)", test, probability),
          row("different addresses (baseline)", baseline, 1),
          row("same sender (evidence)", senders, senderProbability),
          row("control 1: V planted in copies of A's payments", control1, binomialTail(control1.k, control1.n, p0)),
          row(`control 2: a 2-byte commitment tail matched in ${plantedPairs} same-address pairs`, control2, control2Probability),
        ].join("\n"),
      );
      expect(control1.gate1.length, "gate 1 reports the planted V").toBeGreaterThan(0);
      expect(control2Probability, "gate 2 catches the planted 2-byte matches").toBeLessThan(ALPHA);
      if (test.gate1.length > 0) throw new Blocked(`STOP: gate 1 found linking windows between payments to A: ${test.gate1.map((hit) => `${hit.window} (${hit.varying} varying)`).join("; ")}`);
      if (probability < ALPHA) throw new Blocked(`STOP: gate 2: k=${test.k} of n=${test.n} same-address pairs share a rare window, P=${probability.toExponential(2)} at p0=${p0.toFixed(4)}`);
      return {
        actual:
          `Same-address pairs: n=${test.n}, k=${test.k}, gate 1 ${test.gate1.length} windows; baseline different-address pairs: n=${baseline.n}, k=${baseline.k}, p0=${p0.toFixed(4)}; P(X ≥ k)=${probability.toExponential(2)}. ` +
          `Same-sender pairs: n=${senders.n}, k=${senders.k}, P=${senderProbability.toExponential(2)}. Controls: planted V gives ${control1.gate1.length} gate-1 windows; ${plantedPairs} planted 2-byte matches give P=${control2Probability.toExponential(2)}.`,
        signatures: [],
        leakage: "Payments to one address share no byte sequence beyond chance; the same holds for payments from one sender.",
      };
    });
  });

  it("11 · costs (evidence)", { timeout: 600_000 }, async () => {
    await run.report.run("11", async () => {
      const transfers = run.ops.filter((op) => op.kind === "transfer" && op.built?.vaultCircuit === "transfer1");
      const cu = transfers.map((op) => op.evidence.computeUnitsConsumed ?? 0);
      const bytes = transfers.map((op) => op.evidence.transactionSize);
      const programMs = transfers.map((op) => Math.round(op.built?.programProveMs ?? 0));
      const sppMs = transfers.map((op) => Math.round(op.built?.sppProveMs ?? 0));
      // Scan time: a fresh wallet's first full scan of every vault output on chain.
      const wallet = await open(run.m.alice, (await logged()).conn);
      const started = performance.now();
      const scan = await wallet.scanStatistics();
      const seconds = (performance.now() - started) / 1000;
      const perThousand = (seconds / Math.max(1, scan.outputs)) * 1000;
      // The helper's trial recognition alone, on 1,000 synthetic vault outputs with as many keys.
      const keys = await B2Keys.fromMnemonic(run.m.alice);
      let synthetic: { outputs: number; keys: number; seconds: number };
      try {
        const material = keys.addressViewMaterial();
        const keyList = [
          { kind: "material", secret: material },
          ...Array.from({ length: scan.keys - 1 }, (_, offset) => ({ kind: "x25519", secret: keys.receiveKeypair(offset + 1).viewingKey().secretBytes() })),
        ];
        const point = () => ViewingKey.generate().publicKey().toBytes();
        const outputs = Array.from({ length: 1000 }, () => ({ r: point(), key: point(), txViewingPk: point(), salt: new Uint8Array(16), slot: 0, ciphertext: new Uint8Array(120) }));
        const begun = performance.now();
        const response = (await callVaultHelper(DEFAULT_VAULT_CONFIG.artifacts, "scan", { keys: keyList, outputs })) as { matches: unknown[] };
        synthetic = { outputs: outputs.length, keys: keyList.length, seconds: (performance.now() - begun) / 1000 };
        material.fill(0);
        expect(response.matches).toEqual([]);
      } finally {
        keys.destroy();
      }
      const costs = {
        transfer: { n: transfers.length, bytes: median(bytes), computeUnits: { min: Math.min(...cu), median: median(cu), max: Math.max(...cu) }, programProofMs: median(programMs), privacyProofMs: median(sppMs) },
        milestone3Transfer: M3_TRANSFER,
        scan: { outputs: scan.outputs, keys: scan.keys, seconds, secondsPerThousandOutputs: perThousand },
        syntheticScan: synthetic,
        addressLength: run.a!.address.length,
      };
      await writeFile(join(EVIDENCE_DIR, "costs.json"), `${JSON.stringify(costs, null, 2)}\n`);
      run.report.section(
        "Test 11: costs",
        [
          "| Item | Milestone 3 | Milestone 5 |",
          "|------|-------------|-------------|",
          `| One-input transfer size (bytes) | ${M3_TRANSFER.bytes} | ${costs.transfer.bytes} |`,
          `| Compute units (min / median / max) | about ${M3_TRANSFER.computeUnits} | ${costs.transfer.computeUnits.min} / ${costs.transfer.computeUnits.median} / ${costs.transfer.computeUnits.max} |`,
          `| Program proof ms (median) | about 850 | ${costs.transfer.programProofMs} |`,
          `| Privacy proof ms (median) | about 135 | ${costs.transfer.privacyProofMs} |`,
          `| Scan of every vault output (fresh wallet) | — | ${scan.outputs} outputs × ${scan.keys} keys in ${seconds.toFixed(2)} s (indexer query, helper runs, decoding), ${perThousand.toFixed(2)} s per 1,000 outputs |`,
          `| Trial recognition alone, 1,000 synthetic outputs | — | ${synthetic.outputs} outputs × ${synthetic.keys} keys in ${synthetic.seconds.toFixed(2)} s |`,
          `| Address string length (characters) | — | ${costs.addressLength} |`,
        ].join("\n"),
      );
      return {
        actual: `Transfer: ${costs.transfer.bytes} B (milestone 3: ${M3_TRANSFER.bytes}), CU median ${costs.transfer.computeUnits.median} (about ${M3_TRANSFER.computeUnits}), program proof ${costs.transfer.programProofMs} ms, privacy proof ${costs.transfer.privacyProofMs} ms. Scan: ${perThousand.toFixed(2)} s per 1,000 vault outputs on chain (${scan.keys} keys; ${scan.outputs} outputs scanned); trial recognition alone ${synthetic.seconds.toFixed(2)} s per 1,000 outputs × ${synthetic.keys} keys. Address: ${costs.addressLength} characters.`,
        signatures: transfers.slice(0, 1).map((op) => ref(op.evidence)),
        leakage: "Sizes and compute units are public and the same for every payment.",
      };
    });
  });
});

const NOTES: readonly string[] = [
  "Curve: the pool's viewing keys are X25519 (`0x04 || u`), so V, R, S and V' are Curve25519 points sent as u-coordinates. The address's v is sign-normalised (v or n − v, whichever puts v·G at the even Edwards point), so the sender's lift of u(V) is exactly V and the recipient's one-time secret is v + h mod n. A request's viewing key is normalised the same way when it stands in for V.",
  "R cannot ride as the encryption's ephemeral key (option a): the pool encrypts every output of a transaction to one transaction viewing key, so two outputs cannot each get a fresh one. R therefore travels as option b: a 33-byte message per vault output inside the pool's transact data, which is part of the vault instruction data. The vault program takes each R from there and makes it a public input of the vault circuit, so it is bound twice (the pool's external-data hash and the vault proof), and the indexer returns it with the vault-tag query.",
  "Decryption with a one-time secret needs an unclamped scalar multiplication, which X25519 does not offer; `vault-prover` computes it with curve25519-dalek and then applies the pool's own key schedule (HKDF-SHA256, AES-256-CTR).",
  "Old tests changed because they asserted that outputs show request viewing keys: milestone 3 test 4 (now: every vault output shows a one-time key that is no participant's own, and no viewing key appears in more than one output), milestone 3 test 6 row i (a request already paid is now known only to the wallet that paid it, so the row has Bob pay a request he paid in test 3 again), milestone 4 test 3's control 1 (it plants the input's one-time key, the value its creator shows), and the milestone 2 Rust end-to-end test (the recipient and the change key now find their vault UTXOs by R and the one-time key instead of the SDK's static-key decryption). Notes of milestones 2 and 3 that described request viewing keys in the clear were reworded; no assertion was weakened.",
  "Paid requests: a version 2 request is paid once, and since its viewing key no longer appears on chain the paying wallet keeps a hash of each request it paid in its state store (an optional `paid` field of the version 1 record, written only when non-empty).",
  "Forged payments: (b) altered the ciphertext of a payment after encryption and before the privacy proof, so its external-data hash covers the altered bytes; the pool accepts it because nothing on chain checks what a ciphertext decrypts to. The wallet's commitment check (the helper recomputes the UTXO hash from the decrypted fields) is what rejects it.",
];
