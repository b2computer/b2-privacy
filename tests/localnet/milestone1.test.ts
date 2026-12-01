import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  generateKeyPairSigner,
  getAddressEncoder,
  getBase58Decoder,
  type Address,
  type Signature,
} from "@solana/kit";
import { SHIELDED_POOL_PROGRAM_ID, buildRegistrationTransaction } from "@heliuslabs/spr";
import { SOL_INTERFACE } from "@heliuslabs/spr/interface";
import { fetchUserRecord, isWalletRegistered } from "@heliuslabs/spr/wallet";
import {
  FileStateStore,
  REQUEST_PREFIX,
  REQUEST_VERSION,
  B2Error,
  B2Keys,
  B2Wallet,
  connect,
  endpointsFromEnv,
  type BuiltTransfer,
  type NetworkRequest,
  type B2Connection,
} from "b2-core";
import { countingSigner, freshMnemonics, type CountingSigner, type RunMnemonics } from "../helpers/actors.js";
import { airdrop, depositToMain, lamportBalance, sendCompiled } from "../helpers/chain.js";
import { EvidenceRecorder, containsBytes, rawBytes, type Evidence } from "../helpers/evidence.js";
import { observerReport } from "../helpers/observer.js";
import { Blocked, Report, type SignatureRef } from "../helpers/report.js";

const ROOT = new URL("../..", import.meta.url).pathname;
const EVIDENCE_DIR = join(ROOT, "evidence", "m1");
const REPORT_PATH = join(EVIDENCE_DIR, "report-section.md");

const SOL = 1_000_000_000n;
const SPONSOR_FUNDING = 50n * SOL;
const ALICE_FUNDING = 5n * SOL;
const ALICE_DEPOSIT = 2n * SOL;
const BOB_AMOUNT = 123_456_789n;
const RECOVERY_AMOUNTS: Readonly<Record<number, bigint>> = { 2: 10_000_001n, 3: 20_000_002n, 4: 30_000_003n, 5: 40_000_004n };
const ZERO_TEST_BOB = 5_000_000n;
const SHAPE_TEST_BOB = 6_000_000n;
const SHAPE_TEST_DAVE = 7_000_000n;
const SHAPE_BASELINES = 3;
const REGISTRATION_FUNDING = 1n * SOL;

const addressEncoder = getAddressEncoder();
const base58 = getBase58Decoder();

interface Run {
  conn: B2Connection;
  requests: NetworkRequest[];
  sponsor: CountingSigner;
  m: RunMnemonics;
  recorder: EvidenceRecorder;
  report: Report;
  wallets: B2Wallet[];
  alice?: B2Wallet;
  carol?: B2Wallet;
  bobStateDir?: string;
  bobClient?: B2Wallet;
  bobMain?: Address;
  aliceMain?: Address;
}

let run: Run;

async function open(mnemonic: string, options: { store?: FileStateStore; connection?: B2Connection; sponsor?: boolean } = {}): Promise<B2Wallet> {
  const wallet = await B2Wallet.open({
    mnemonic,
    connection: options.connection ?? run.conn,
    ...(options.sponsor === false ? {} : { sponsor: run.sponsor.signer }),
    ...(options.store === undefined ? {} : { store: options.store }),
  });
  run.wallets.push(wallet);
  return wallet;
}

async function newConnection(): Promise<B2Connection> {
  return connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => run.requests.push(entry) });
}

async function capture(signature: Signature, test: string, label: string): Promise<Evidence> {
  return run.recorder.capture(signature, test, label);
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

async function registered(owner: Address): Promise<boolean> {
  return isWalletRegistered({ rpc: run.conn.client, owner });
}

function allBuilt(): BuiltTransfer[] {
  return run.wallets.flatMap((wallet) => [...wallet.built]);
}

function lamportDelta(entry: Evidence, address: string): number {
  const account = entry.accounts.find((candidate) => candidate.address === address);
  if (!account || account.preLamports === null || account.postLamports === null) return 0;
  return account.postLamports - account.preLamports;
}

function ownerTags(entry: Evidence): string[] {
  return entry.shielded.flatMap((event) => event.outputs.map((output) => output.ownerTag));
}

/** What one transaction shows publicly, with addresses named by their role. */
function leakOf(entry: Evidence): string {
  const role = (address: string) => run.recorder.roles.get(address) ?? "pool/program account";
  const moves = entry.accounts
    .map((account) => [account.address, (account.postLamports ?? 0) - (account.preLamports ?? 0)] as const)
    .filter(([address, delta]) => delta !== 0 && run.recorder.roles.has(address) && (address !== entry.feePayer || -delta !== entry.fee));
  const describeMove = ([address, delta]: readonly [string, number]) =>
    `${role(address)} ${delta > 0 ? "+" : ""}${delta}${address === entry.feePayer ? ` (incl. ${entry.fee} fee)` : ""}`;
  return (
    `${entry.label}: fee payer ${role(entry.feePayer)}; signers ${entry.signers.map(role).join(", ")}; ` +
    `owner tags [${ownerTags(entry).map(role).join(", ") || "none"}]; lamports ${moves.map(describeMove).join(", ") || "none beyond the fee"}`
  );
}

function unitsRange(entries: readonly Evidence[]): string {
  const units = entries.map((entry) => entry.computeUnitsConsumed ?? 0);
  return units.length === 0 ? "n/a" : `${Math.min(...units)}–${Math.max(...units)} (n=${units.length})`;
}

/** STOP rule: a failure that needs a registry record is reported as blocked, naming its stage. */
async function registryStop<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    const logs = error instanceof B2Error ? ((error.details?.["logs"] as string[] | undefined) ?? []) : [];
    const text = `${error instanceof Error ? error.message : String(error)}\n${logs.join("\n")}`;
    if (/registry|user.?record|regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ/i.test(text)) {
      const stage = error instanceof B2Error ? error.stage : "unknown";
      throw new Blocked(`the protocol required a registry record at stage "${stage}": ${text.slice(0, 600)}`);
    }
    throw error;
  }
}

/** A request whose payload is a plain 32-byte Solana key, checksummed exactly like a real one. */
function checksummedPlainAddress(address: Address): string {
  const body = new Uint8Array([REQUEST_VERSION, ...addressEncoder.encode(address)]);
  const once = createHash("sha256").update(body).digest();
  const checksum = createHash("sha256").update(once).digest().subarray(0, 4);
  return REQUEST_PREFIX + base58.decode(new Uint8Array([...body, ...checksum]));
}

describe("b2-core milestone 1 on localnet", () => {
  beforeAll(async () => {
    const requests: NetworkRequest[] = [];
    const conn = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => requests.push(entry) });
    const recorder = new EvidenceRecorder(conn, EVIDENCE_DIR);
    await recorder.reset();
    const report = new Report({ evidenceLink: "evidence/m1", heading: "###" });
    run = { conn, requests, sponsor: await countingSigner(), m: freshMnemonics(), recorder, report, wallets: [] };

    report.plan("1", "Unregistered receive and spend", "Bob (i=1, unregistered) is paid by Alice; a fresh mnemonic-only Bob client syncs, sees the exact amount and spends that output privately to Carol's request; Carol sees it; no registry record for Bob before or after; sponsor pays Bob's fee.");
    report.plan("2", "Fail closed on a plain address", "pay() given an ordinary unregistered Solana address throws a typed B2Error before any network request or signature; no built transaction has a public leg.");
    report.plan("3", "Seed recovery", "With all client state deleted, a client built from the mnemonic alone re-derives i=1..5, syncs, and recovers the exact balances.");
    report.plan("4", "Main wallet absence", "Bob's i=0 address is never a signer, account, or owner tag in any transaction of tests 1-3 (raw bytes included).");
    report.plan("5", "Zero-value output (evidence)", "Record whether a real 0-lamport output to Dave is accepted, where it is rejected, whether Dave can discover/decrypt it, and how its public shape compares with a same-shape positive transfer.");
    report.plan("6", "Registration cost (evidence)", "Record fee payer, signers, registry account size, lamports moved, and compute units for an owner-paid and a sponsor-paid registration.");
    report.plan("7", "Observer report (evidence)", "From public chain data plus Alice's and Bob's i=0 addresses, list every signer/owner-tag address and every link, facts separated from inferences.");

    const funded = await airdrop(conn, run.sponsor.address, SPONSOR_FUNDING);
    const fundedEvidence = await capture(funded.signature, "0", "airdrop-sponsor");
    recorder.annotate(run.sponsor.address, "sponsor");
    recorder.annotate(fundedEvidence.feePayer, "localnet faucet (airdrops)");
  });

  afterAll(async () => {
    for (const wallet of run.wallets) wallet.destroy();
    await run.recorder.writeLegend();
    const rows = run.report.rows;
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const transfers = run.recorder.entries.filter((entry) => entry.feePayer === run.sponsor.address && entry.shielded.length > 0);
    const sponsorCosts = [...new Set(transfers.map((entry) => -lamportDelta(entry, run.sponsor.address)))];
    const fees = [...new Set(transfers.map((entry) => entry.fee))];
    const header = [
      "## Milestone 1 · single-use private payment requests",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4"])}; evidence tests ${statusOf(["5", "6", "7"])}. ` +
        (rows.find((row) => row.id === "1")?.status === "pass"
          ? "No STOP condition was hit: an unregistered one-time key received and spent privately without any registry record."
          : "Test 1 did not pass; see its row for the stage that failed."),
      "",
      `Generated by \`pnpm test:local\` on ${new Date().toISOString()}. Localnet only; every request went to 127.0.0.1 ` +
        `(${run.requests.length} requests, ${run.requests.filter((entry) => !entry.loopback).length} non-loopback).`,
      "",
      `Evidence: ${run.recorder.entries.length} transaction files in [\`evidence/m1/\`](evidence/m1/), the observer output in ` +
        "[`evidence/m1/observer-report.json`](evidence/m1/observer-report.json), and the reviewer legend in " +
        "[`evidence/m1/legend.json`](evidence/m1/legend.json).",
    ].join("\n");
    run.report.environment("Network", "localnet: zolana CLI cli-v0.10.0 `zolana dev start` (surfpool --offline, local Photon, local prover)");
    run.report.environment("Endpoints", `${run.conn.endpoints.solanaRpcUrl}, ${run.conn.endpoints.indexerUrl}, ${run.conn.endpoints.proverUrl}`);
    run.report.environment("SDK", "@heliuslabs/spr 0.9.0-alpha, @solana/kit 8.3.0 (upstream lockfile)");
    run.report.environment("Reference", "helius-labs/privacy-ring-examples@9e5d69ade7e0c107a2929306d3b758a8969e1089 typescript-client/");
    run.report.environment("Node", process.version);
    run.report.environment("Ring", "default ring (ConfidentialTransfer without a ring program id)");
    for (const note of NOTES) run.report.note(note);
    run.report.note(
      `Cost per sponsored transfer in this run: the sponsor's balance fell by ${sponsorCosts.join(" or ")} lamports (transaction fee ${fees.join(" or ")} for two signatures, the rest is the tree fee); ` +
        "the rent for each new nullifier PDA is fronted by the pool's tree account, not by the sponsor or the spender.",
    );
    await run.report.write(REPORT_PATH, header);
  });

  it("1 · unregistered receive and spend", async () => {
    await run.report.run("1", () => registryStop(async () => {
      const { recorder, sponsor, m } = run;

      // Bob creates the request from his seed; no network, no registration.
      const bobRequester = await open(m.bob, { sponsor: false });
      const bobRequest = bobRequester.request(1);
      const bobOneTime = bobRequester.receiveAddress(1);
      const bobMain = bobRequester.mainAddress;
      run.bobMain = bobMain;
      recorder.annotate(bobMain, "bob main (i=0)");
      recorder.annotate(bobOneTime, "bob one-time (i=1)");

      const recordBefore = await fetchUserRecord({ rpc: run.conn.client, owner: bobOneTime });
      expect(recordBefore).toBeUndefined();
      expect(await registered(bobMain)).toBe(false);

      const carol = await open(m.carol);
      run.carol = carol;
      const carolRequest = carol.request(1);
      recorder.annotate(carol.receiveAddress(1), "carol one-time (i=1)");

      const alice = await open(m.alice);
      run.alice = alice;
      run.aliceMain = alice.mainAddress;
      recorder.annotate(alice.mainAddress, "alice main (i=0)");
      const aliceFunded = await capture((await airdrop(run.conn, alice.mainAddress, ALICE_FUNDING)).signature, "1", "airdrop-alice-main");
      const deposit = await capture((await depositToMain(run.conn, m.alice, ALICE_DEPOSIT)).signature, "1", "alice-deposit");
      await alice.sync([0]);
      expect(alice.balance(0)).toBe(ALICE_DEPOSIT);

      const paid = await alice.pay(bobRequest, BOB_AMOUNT);
      const payEvidence = await capture(paid.signature, "1", "alice-pays-bob-i1");
      expect(paid.built.feePayer).toBe(sponsor.address);
      expect(paid.built.ownerSigners).toEqual([alice.mainAddress]);
      expect(payEvidence.err).toBeNull();
      expect(ownerTags(payEvidence)).toContain(bobOneTime);

      // A fresh client: new connection, empty state, nothing but the mnemonic.
      run.bobStateDir = await mkdtemp(join(tmpdir(), "b2-bob-"));
      const bob = await open(m.bob, { connection: await newConnection(), store: new FileStateStore(run.bobStateDir) });
      run.bobClient = bob;
      await bob.sync([1]);
      expect(bob.balance(1)).toBe(BOB_AMOUNT);
      const outputs = bob.unspent(1);
      expect(outputs).toHaveLength(1);
      expect(outputs[0]!.amount).toBe(BOB_AMOUNT);
      expect(await lamportBalance(run.conn, bobOneTime)).toBe(0n);

      const sponsorBefore = await lamportBalance(run.conn, sponsor.address);
      const spent = await bob.spend(1, carolRequest, { output: outputs[0]!.hash });
      const spendEvidence = await capture(spent.signature, "1", "bob-i1-spends-to-carol");
      const sponsorAfter = await lamportBalance(run.conn, sponsor.address);
      expect(spendEvidence.err).toBeNull();
      expect(spendEvidence.feePayer).toBe(sponsor.address);
      expect([...spendEvidence.signers].sort()).toEqual([sponsor.address, bobOneTime].sort());
      expect(spent.built.ownerSigners).toEqual([bobOneTime]);
      expect(spent.built.recipients.map((recipient) => recipient.amount)).toEqual([BOB_AMOUNT]);
      expect(sponsorBefore - sponsorAfter).toBeGreaterThanOrEqual(BigInt(spendEvidence.fee));
      expect(lamportDelta(spendEvidence, sponsor.address)).toBeLessThanOrEqual(-spendEvidence.fee);
      const bobAccount = spendEvidence.accounts.find((account) => account.address === bobOneTime)!;
      expect(bobAccount.writable).toBe(false);
      expect(bobAccount.preLamports).toBe(0);
      expect(bobAccount.postLamports).toBe(0);
      expect(await lamportBalance(run.conn, bobOneTime)).toBe(0n);

      await carol.sync([1]);
      expect(carol.balance(1)).toBe(BOB_AMOUNT);
      await bob.sync([1]);
      expect(bob.balance(1)).toBe(0n);

      expect(await fetchUserRecord({ rpc: run.conn.client, owner: bobOneTime })).toBeUndefined();
      expect(await registered(bobOneTime)).toBe(false);
      expect(await registered(bobMain)).toBe(false);

      return {
        actual:
          `Alice paid ${BOB_AMOUNT} lamports to Bob's i=1 request; a fresh mnemonic-only client synced and saw exactly ${BOB_AMOUNT} in 1 output, ` +
          `spent it whole to Carol's request (Carol sees ${BOB_AMOUNT}, Bob 0). No registry record for Bob i=1 or i=0 before or after. ` +
          `Spend fee payer = sponsor (paid ${sponsorBefore - sponsorAfter} lamports incl. ${spendEvidence.fee} fee); Bob i=1 is a read-only signer holding 0 lamports.`,
        signatures: [ref(aliceFunded), ref(deposit), ref(payEvidence), ref(spendEvidence)],
        leakage: [deposit, payEvidence, spendEvidence].map(leakOf).join(".\n"),
      };
    }));
  });

  it("2 · fail closed on an ordinary Solana address", async () => {
    await run.report.run("2", async () => {
      const alice = run.alice!;
      const plain = (await generateKeyPairSigner()).address;
      expect(await registered(plain)).toBe(false);

      const requestsBefore = run.requests.length;
      const signaturesBefore = run.sponsor.signatures();
      const builtBefore = allBuilt().length;
      const attempts = [plain, `${REQUEST_PREFIX}${plain}`, checksummedPlainAddress(plain)];
      const codes: string[] = [];
      for (const attempt of attempts) {
        const error = await alice.pay(attempt, 1_000_000n).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(B2Error);
        expect((error as B2Error).stage).toBe("request");
        codes.push((error as B2Error).code);
      }
      expect(run.requests.length).toBe(requestsBefore);
      expect(run.sponsor.signatures()).toBe(signaturesBefore);
      expect(allBuilt().length).toBe(builtBefore);

      const built = allBuilt();
      expect(built.length).toBeGreaterThan(0);
      for (const transfer of built) {
        expect(transfer.interfaceTransfers).toEqual([]);
        expect(transfer.withdrawal).toBe(false);
        expect(transfer.accounts.map((account) => account.address)).not.toContain(SOL_INTERFACE);
        expect(transfer.circuit.kind).toBe("confidentialSigner");
      }
      // The same holds on chain for every pay/spend that landed so far: lamports
      // move only between the fee payer and accounts the shielded pool owns.
      const landed = built.filter((transfer) => transfer.signature !== undefined);
      for (const transfer of landed) {
        const entry = run.recorder.entries.find((candidate) => candidate.signature === transfer.signature)!;
        expect(entry.accounts.map((account) => account.address)).not.toContain(SOL_INTERFACE);
        const participants = new Set([...entry.signers.filter((signer) => signer !== entry.feePayer), ...ownerTags(entry)]);
        for (const account of entry.accounts) {
          const delta = (account.postLamports ?? 0) - (account.preLamports ?? 0);
          if (delta === 0) continue;
          if (account.address === entry.feePayer) {
            expect(delta).toBeLessThan(0);
            continue;
          }
          expect(participants.has(account.address), `${account.address} is a participant`).toBe(false);
          const onChain = await run.conn.client.getAccount(account.address as Address);
          expect(onChain?.owner, `${account.address} owner`).toBe(SHIELDED_POOL_PROGRAM_ID);
        }
      }

      return {
        actual:
          `pay() threw B2Error [${codes.join(", ")}] for a bare address, "b2:"+address, and a correctly checksummed 32-byte payload; ` +
          `0 network requests, 0 signatures, 0 transactions built. All ${built.length} built transfers use the confidential circuit with no interface transfer, ` +
          "no withdrawal account and no SOL interface account. On chain, lamports moved only from the sponsor (fee + tree fee) and between " +
          "accounts owned by the shielded pool (the tree fronts nullifier-PDA rent); no participant's balance changed.",
        signatures: [],
        leakage: "None: rejected locally before any request, so neither the RPC nor the indexer learns the address.",
      };
    });
  });

  it("3 · seed recovery", async () => {
    await run.report.run("3", async () => {
      const alice = run.alice!;
      const requester = await open(run.m.bob, { sponsor: false });
      const refs: SignatureRef[] = [];
      const payments: Evidence[] = [];
      for (const [index, amount] of Object.entries(RECOVERY_AMOUNTS)) {
        const i = Number(index);
        run.recorder.annotate(requester.receiveAddress(i), `bob one-time (i=${i})`);
        const sent = await alice.pay(requester.request(i), amount);
        const entry = await capture(sent.signature, "3", `alice-pays-bob-i${i}`);
        payments.push(entry);
        refs.push(ref(entry));
      }

      // Delete every bit of Bob's client state.
      run.bobClient!.destroy();
      requester.destroy();
      await rm(run.bobStateDir!, { recursive: true, force: true });
      expect(existsSync(run.bobStateDir!)).toBe(false);

      const freshDir = await mkdtemp(join(tmpdir(), "b2-bob-recovered-"));
      const recovered = await open(run.m.bob, { connection: await newConnection(), store: new FileStateStore(freshDir) });
      const indices = [1, 2, 3, 4, 5];
      await recovered.sync(indices);
      const balances = Object.fromEntries(indices.map((i) => [i, recovered.balance(i)]));
      expect(balances).toEqual({ 1: 0n, ...RECOVERY_AMOUNTS });
      expect(recovered.outputs(1).map((output) => [output.amount, output.spent])).toEqual([[BOB_AMOUNT, true]]);
      await rm(freshDir, { recursive: true, force: true });

      return {
        actual:
          "State directory deleted; a new client from the mnemonic alone re-derived i=1..5 and synced: " +
          indices.map((i) => `i=${i}: ${balances[i]}`).join(", ") +
          ` (i=1 shows its ${BOB_AMOUNT}-lamport output as spent).`,
        signatures: refs,
        leakage: `${payments.map(leakOf).join(".\n")}.\nRecovery itself sends nothing on chain; it queries the indexer for the five one-time keys' own tags.`,
      };
    });
  });

  it("4 · main wallet absence", async () => {
    await run.report.run("4", async () => {
      const entries = run.recorder.entriesFor(["0", "1", "2", "3"]);
      expect(entries.length).toBeGreaterThan(0);
      const clientRequests = [...run.requests];
      const keys = await B2Keys.fromMnemonic(run.m.bob);
      try {
        const bobMain = keys.mainAddress();
        const main = keys.mainKeypair();
        const needles: Record<string, Uint8Array> = {
          "signing public key": new Uint8Array(addressEncoder.encode(bobMain)),
          "viewing public key": main.viewingPublicKey().toBytes(),
          "nullifier public key": main.nullifierPublicKey(),
          "owner hash": main.ownerHash(),
        };
        for (const entry of entries) {
          expect(entry.feePayer).not.toBe(bobMain);
          expect(entry.signers).not.toContain(bobMain);
          expect(entry.accounts.map((account) => account.address)).not.toContain(bobMain);
          expect(ownerTags(entry)).not.toContain(bobMain);
          expect(JSON.stringify(entry.innerInstructions)).not.toContain(bobMain);
          expect(entry.logs.join("\n")).not.toContain(bobMain);
          const bytes = rawBytes(entry);
          for (const [name, needle] of Object.entries(needles)) {
            expect(containsBytes(bytes, needle), `${name} of Bob i=0 in ${entry.file}`).toBe(false);
          }
        }
        const history = await run.conn.client.solanaRpc.getSignaturesForAddress(bobMain).send();
        expect(history).toEqual([]);
        expect(await run.conn.client.getAccount(bobMain)).toBeUndefined();

        const asText = [bobMain, Buffer.from(needles["signing public key"]!).toString("hex"), Buffer.from(needles["signing public key"]!).toString("base64")];
        const leaked = clientRequests.filter((entry) => asText.some((needle) => entry.body.includes(needle) || entry.url.includes(needle)));
        expect(leaked).toHaveLength(0);

        return {
          actual:
            `Checked ${entries.length} transactions (setup + tests 1-3): Bob i=0 is never fee payer, signer, account or owner tag, ` +
            "and neither its signing key, viewing key, nullifier key nor owner hash occurs anywhere in the raw transaction bytes. " +
            `getSignaturesForAddress(Bob i=0) = [] and the account does not exist. None of the ${clientRequests.length} RPC/indexer/prover requests made by the clients in tests 1-3 mention it.`,
          signatures: entries.filter((entry) => entry.test !== "0").map(ref),
          leakage: "Bob i=0: none.",
        };
      } finally {
        keys.destroy();
      }
    });
  });

  it("5 · zero-value output (evidence)", async () => {
    await run.report.run("5", async () => {
      const alice = run.alice!;
      const dave = await open(run.m.dave);
      const requester = await open(run.m.bob, { sponsor: false });
      run.recorder.annotate(dave.receiveAddress(1), "dave one-time (i=1)");
      run.recorder.annotate(dave.receiveAddress(2), "dave one-time (i=2)");
      run.recorder.annotate(requester.receiveAddress(6), "bob one-time (i=6)");
      run.recorder.annotate(requester.receiveAddress(7), "bob one-time (i=7)");

      let zero: { accepted: boolean; stage: string; detail: string; evidence?: Evidence; built?: BuiltTransfer };
      try {
        const sent = await alice.payMany(
          [
            { request: requester.request(6), amount: ZERO_TEST_BOB },
            { request: dave.request(1), amount: 0n },
          ],
          { allowZeroAmount: true },
        );
        zero = { accepted: true, stage: "landed (SDK, prover and program all accepted)", detail: "", evidence: await capture(sent.signature, "5", "alice-pays-bob-i6-and-zero-to-dave-i1"), built: sent.built };
      } catch (error) {
        zero = {
          accepted: false,
          stage: error instanceof B2Error ? (error.stage ?? "unknown") : "unknown",
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        };
      }

      let discovery = "not applicable (rejected)";
      if (zero.accepted && zero.evidence) {
        await dave.sync([1]);
        const txHashes = new Set(zero.evidence.shielded.flatMap((event) => event.outputs.map((output) => output.hash)));
        const found = dave.outputs(1).filter((output) => txHashes.has(output.hash));
        discovery =
          found.length > 0
            ? `yes: Dave's wallet discovered ${found.length} output(s) in this transaction and decrypted amount ${found.map((output) => output.amount).join(", ")} (balance ${dave.balance(1)})`
            : `no: Dave's sync found no output from this transaction (wallet holds ${dave.outputs(1).length} output(s))`;
      }

      // Same-shape positive transfers: one to compare feature by feature, and
      // three in total to measure how much compute units vary between them.
      const baselines: { evidence: Evidence; built: BuiltTransfer }[] = [];
      for (let k = 0; k < SHAPE_BASELINES; k++) {
        run.recorder.annotate(requester.receiveAddress(7 + k), `bob one-time (i=${7 + k})`);
        run.recorder.annotate(dave.receiveAddress(2 + k), `dave one-time (i=${2 + k})`);
        const sent = await alice.payMany([
          { request: requester.request(7 + k), amount: SHAPE_TEST_BOB + BigInt(k) },
          { request: dave.request(2 + k), amount: SHAPE_TEST_DAVE + BigInt(k) },
        ]);
        baselines.push({ evidence: await capture(sent.signature, "5", `alice-pays-bob-i${7 + k}-and-dave-i${2 + k}`), built: sent.built });
      }
      await dave.sync([2]);
      expect(dave.balance(2)).toBe(SHAPE_TEST_DAVE);

      const positive = baselines[0]!;
      const baselineUnits = baselines.map((baseline) => baseline.evidence.computeUnitsConsumed ?? 0);
      const comparison = zero.evidence && zero.built ? compareShapes(zero.evidence, zero.built, positive.evidence, positive.built, baselineUnits) : [];
      const differing = comparison.filter((row) => row.differs).map((row) => row.feature);
      const table = [
        "| Feature | Zero-value transfer | Positive transfer | Differs |",
        "|---------|---------------------|-------------------|---------|",
        ...comparison.map((row) => `| ${row.feature} | ${row.zero} | ${row.positive} | ${row.differs ? "**yes**" : "no"} |`),
      ].join("\n");
      const unitsLine = [zero.evidence, ...baselines.map((baseline) => baseline.evidence)]
        .filter((entry): entry is Evidence => entry !== undefined)
        .map((entry) => `${entry.label}: ${entry.computeUnitsConsumed} CU, first leaf ${entry.shielded[0]?.outputs[0]?.leafIndex ?? "?"}`)
        .join("; ");
      run.report.section(
        "Test 5: zero-value output",
        [
          `- Zero-value transfer (Alice → Bob i=6 ${ZERO_TEST_BOB} lamports + Dave i=1 **0** lamports as a real \`send\`, not SDK padding): **${zero.accepted ? "accepted" : "rejected"}** at stage: ${zero.stage}${zero.detail ? ` (${zero.detail})` : ""}.`,
          `- Can Dave discover and decrypt it? ${discovery}.`,
          `- Comparison: ${SHAPE_BASELINES} positive transfers of the same shape (1 input; Alice change, Bob, Dave, and 1 SDK padding output), e.g. Alice → Bob i=7 ${SHAPE_TEST_BOB} + Dave i=2 ${SHAPE_TEST_DAVE}. The table compares the zero-value transfer with the first one; compute units are compared with the range of all ${SHAPE_BASELINES}.`,
          `- Public features that differ: ${comparison.length === 0 ? "not compared (zero-value transfer did not land)" : differing.length === 0 ? "**none**" : differing.join(", ")}.`,
          `- Compute units per transfer: ${unitsLine}. Compute units already vary between positive transfers of one shape: the 1-input/2-output transfers of tests 1 and 3 used ${unitsRange(run.recorder.entriesFor(["1", "3"]).filter((entry) => entry.label.includes("pays") || entry.label.includes("spends")))} CU. ` +
            "Tree position and the nullifier PDA's bump search change from one transaction to the next, so one CU difference cannot be attributed to the zero amount.",
          "",
          table,
        ].join("\n"),
      );
      return {
        actual:
          `Zero-value output ${zero.accepted ? "accepted by SDK, prover and program" : `rejected at ${zero.stage}`}. Dave discovery: ${discovery}. ` +
          `Public shape vs same-shape positive transfers: ${comparison.length === 0 ? "not compared" : differing.length === 0 ? "indistinguishable on every recorded feature (compute units within the positive range)" : `differs in ${differing.join(", ")}`}.`,
        signatures: [...(zero.evidence ? [ref(zero.evidence)] : []), ...baselines.map((baseline) => ref(baseline.evidence))],
        leakage: "Both kinds name Alice (change and padding), Bob's and Dave's one-time addresses as owner tags; no amount, including the zero, is visible.",
      };
    });
  });

  it("6 · registration cost (evidence)", async () => {
    await run.report.run("6", async () => {
      const rows: string[] = [];
      const refs: SignatureRef[] = [];
      const summaries: string[] = [];
      for (const variant of [
        { who: "erin" as const, payer: "owner" as const },
        { who: "frank" as const, payer: "sponsor" as const },
      ]) {
        const keys = await B2Keys.fromMnemonic(run.m[variant.who]);
        try {
          const keypair = keys.receiveKeypair(1);
          const owner = keypair.toSolanaSigner();
          run.recorder.annotate(owner.address, `${variant.who} registered key (i=1)`);
          if (variant.payer === "owner") {
            refs.push(ref(await capture((await airdrop(run.conn, owner.address, REGISTRATION_FUNDING)).signature, "6", `airdrop-${variant.who}`)));
          }
          try {
            const transaction = await buildRegistrationTransaction({
              client: run.conn.client,
              owner: owner.address,
              address: keypair.shieldedAddress(),
              ...(variant.payer === "sponsor" ? { payer: run.sponsor.address } : {}),
            });
            if (transaction === undefined) throw new Error("buildRegistrationTransaction returned undefined (already registered)");
            const signers = variant.payer === "sponsor" ? [run.sponsor.signer, owner] : [owner];
            const sent = await sendCompiled(run.conn, signers, transaction);
            const entry = await capture(sent.signature, "6", `register-${variant.who}-${variant.payer}-pays`);
            refs.push(ref(entry));
            const record = await fetchUserRecord({ rpc: run.conn.client, owner: owner.address });
            const created = entry.accounts.filter((account) => !account.signer && (account.preLamports ?? 0) === 0 && (account.postLamports ?? 0) > 0);
            const recordAccount = created[0];
            const info = recordAccount ? await run.conn.client.getAccount(recordAccount.address as Address) : undefined;
            const moved = entry.accounts
              .map((account) => [account.address, (account.postLamports ?? 0) - (account.preLamports ?? 0)] as const)
              .filter(([, delta]) => delta !== 0)
              .map(([address, delta]) => `${address === run.sponsor.address ? "sponsor" : address === owner.address ? "owner" : address === recordAccount?.address ? "record PDA" : address.slice(0, 6)} ${delta > 0 ? "+" : ""}${delta}`)
              .join(", ");
            rows.push(
              `| ${variant.payer} pays | accepted | ${entry.feePayer === run.sponsor.address ? "sponsor" : "owner"} | ${entry.signers.map((signer) => (signer === run.sponsor.address ? "sponsor" : signer === owner.address ? "owner" : signer)).join(", ")} | ` +
                `${info ? `${info.data.length} bytes, ${info.lamports} lamports rent` : "?"} | ${moved} | ${entry.fee} | ${entry.computeUnitsConsumed ?? "?"} | ${record ? "present" : "missing"} |`,
            );
            summaries.push(
              `${variant.payer}-paid: accepted, fee payer ${entry.feePayer === run.sponsor.address ? "sponsor" : "owner"}, ${entry.signers.length} signer(s), record ${info?.data.length ?? "?"} B / ${info?.lamports ?? "?"} lamports, ${entry.computeUnitsConsumed ?? "?"} CU`,
            );
          } catch (error) {
            const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
            rows.push(`| ${variant.payer} pays | **rejected** | — | — | — | — | — | — | ${detail.replaceAll("|", "\\|").slice(0, 300)} |`);
            summaries.push(`${variant.payer}-paid: rejected (${detail.slice(0, 200)})`);
          }
        } finally {
          keys.destroy();
        }
      }
      run.report.section(
        "Test 6: registration cost",
        [
          "Registration is not part of the B2 flow; these keys belong to throwaway identities (Erin, Frank), not to Bob.",
          "",
          "| Variant | Outcome | Fee payer | Signers | Registry account | Lamports moved | Tx fee | Compute units | Record |",
          "|---------|---------|-----------|---------|------------------|----------------|--------|---------------|--------|",
          ...rows,
        ].join("\n"),
      );
      return {
        actual: summaries.join("; "),
        signatures: refs,
        leakage: "A registration publishes the owner address, its nullifier and viewing public keys in a PDA forever; a sponsor-paid one also links sponsor and owner.",
      };
    });
  });

  it("7 · observer report (evidence)", async () => {
    await run.report.run("7", async () => {
      const report = observerReport(run.recorder.entries, { aliceMain: run.aliceMain!, bobMain: run.bobMain! });
      await writeFile(join(EVIDENCE_DIR, "observer-report.json"), `${JSON.stringify(report, null, 2)}\n`);
      expect(report.transactions.length).toBe(run.recorder.entries.length);

      const legend = run.recorder.roles;
      const truth = (label: string): string => {
        const address = report.addresses.find((entry) => entry.label === label)?.address;
        return address ? `${label} [${legend.get(address) ?? "?"}]` : label;
      };
      const hops = report.addresses
        .filter((entry) => entry.asSigner.length > 0 && entry.asOwnerTag.length > 0 && entry.asFeePayer.length === 0 && !entry.label.endsWith("_MAIN"))
        .map((entry) => {
          const next = [...new Set(report.links.filter((link) => link.from === entry.label && link.strength === "value").map((link) => truth(link.to)))];
          return `${truth(entry.label)} → ${next.join(", ")}`;
        });
      const addressRows = report.addresses.map(
        (entry) =>
          `| ${entry.label} | \`${entry.address}\` | ${entry.asFeePayer.length} | ${entry.asSigner.length} | ${entry.asOwnerTag.length} | ${legend.get(entry.address) ?? "?"} |`,
      );
      const pairRows = report.pairs.map(
        (pair) => `| ${pair.a} | ${pair.b} | ${pair.strength} | ${pair.transactions} | ${pair.relations.join("; ")} |`,
      );
      const bobReach = report.reach["BOB_MAIN"]!;
      const aliceReach = report.reach["ALICE_MAIN"]!;
      run.report.section(
        "Test 7: observer report",
        [
          `Inputs: ${report.inputs.transactions} transactions of public chain data (the evidence files: RPC \`getTransaction\` plus Photon's parse of the same instruction data) ` +
            "and two addresses, ALICE_MAIN and BOB_MAIN. P1, P2, …, SPONSOR_A and FUNDER_A are the observer's own labels. " +
            "The ground-truth column comes from the legend and is shown for the reader only; the observer never reads it.",
          "",
          "### Every address seen as signer or owner tag",
          "",
          "| Observer label | Address | Fee payer in | Signer in | Owner tag in | Ground truth (not available to the observer) |",
          "|----------------|---------|--------------|-----------|--------------|-----------------------------------------------|",
          ...addressRows,
          "",
          "### Links between one-time addresses, the sponsor and the main wallets (facts)",
          "",
          "`value`: a private output, deposit or SOL transfer from one to the other. `weak`: they only share a transaction (a sponsor paying a signer's fee).",
          "",
          "| A | B | Strength | Txs | Relations |",
          "|---|---|----------|-----|-----------|",
          ...pairRows,
          "",
          `- BOB_MAIN reaches nobody by value links${bobReach.byValueLinks.length ? ` (${bobReach.byValueLinks.join(", ")})` : ""} and ${bobReach.byAnyLink.length ? bobReach.byAnyLink.join(", ") : "nobody"} by any link.`,
          `- ALICE_MAIN reaches by value links: ${aliceReach.byValueLinks.join(", ") || "nobody"}; by any link (including the shared sponsor): ${aliceReach.byAnyLink.join(", ") || "nobody"}.`,
          "",
          "### Facts (directly visible on chain)",
          "",
          ...report.facts.map((fact) => `- ${fact}`),
          "",
          "### Inferences (drawn by the observer, not proven)",
          "",
          ...report.inferences.map((inference) => `- ${inference}`),
          "",
          "### Evaluation against ground truth (reader only)",
          "",
          `- The observer cannot attribute any Bob one-time address to BOB_MAIN: BOB_MAIN has ${bobReach.byAnyLink.length} links of any kind.`,
          "- It does learn, for every Bob one-time address, that ALICE_MAIN paid it (owner tag in a transaction ALICE_MAIN signed).",
          `- It sees each spent one-time address's next hop: ${hops.join("; ") || "none"}.`,
          "- It can tell one-time addresses apart from ordinary wallets (no SOL, no fees, sponsored), and it can cluster all sponsored activity by the single sponsor.",
        ].join("\n"),
      );
      return {
        actual:
          `Observer report written (${report.addresses.length} signer/owner-tag addresses, ${report.pairs.length} linked pairs, ${report.facts.length} facts, ${report.inferences.length} inferences). ` +
          `BOB_MAIN: no link of any kind. ALICE_MAIN: value links to ${aliceReach.byValueLinks.length} addresses (her funder and every one-time address she paid).`,
        signatures: [],
        leakage: "One-time addresses are publicly linked to their payer, to the next hop when spent, and to the shared sponsor; none to Bob's main wallet.",
      };
    });
  });
});

interface ShapeRow {
  readonly feature: string;
  readonly zero: string;
  readonly positive: string;
  readonly differs: boolean;
}

function normalizeLog(line: string): string {
  return line
    .replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, "<address>")
    .replace(/\d+/g, "<n>");
}

function compareShapes(
  zero: Evidence,
  zeroBuilt: BuiltTransfer,
  positive: Evidence,
  positiveBuilt: BuiltTransfer,
  baselineUnits: readonly number[],
): ShapeRow[] {
  const row = (feature: string, a: unknown, b: unknown): ShapeRow => {
    const zeroText = typeof a === "string" ? a : JSON.stringify(a);
    const positiveText = typeof b === "string" ? b : JSON.stringify(b);
    return { feature, zero: zeroText, positive: positiveText, differs: zeroText !== positiveText };
  };
  const roles = (entry: Evidence) =>
    entry.accounts.map((account) => `${account.signer ? "s" : "-"}${account.writable ? "w" : "r"}`).join("");
  const programs = (entry: Evidence) => entry.instructions.map((instruction) => instruction.programId.slice(0, 8)).join(",");
  const payloads = (entry: Evidence) => entry.shielded.flatMap((event) => event.outputs.map((output) => output.payloadLength)).join(",");
  const distinctTags = (entry: Evidence) => new Set(ownerTags(entry)).size;
  const logs = (entry: Evidence) => entry.logs.map(normalizeLog);
  const logsEqual = JSON.stringify(logs(zero)) === JSON.stringify(logs(positive));
  return [
    row("circuit id", zeroBuilt.circuit, positiveBuilt.circuit),
    row("programs", programs(zero), programs(positive)),
    row("account count", zero.accounts.length, positive.accounts.length),
    row("account roles (s=signer, w=writable)", roles(zero), roles(positive)),
    row("signer count", zero.signers.length, positive.signers.length),
    row("inputs / nullifiers", zero.shielded.reduce((n, e) => n + e.nullifiers.length, 0), positive.shielded.reduce((n, e) => n + e.nullifiers.length, 0)),
    row("output count", ownerTags(zero).length, ownerTags(positive).length),
    row("distinct owner tags", distinctTags(zero), distinctTags(positive)),
    row("output payload sizes", payloads(zero), payloads(positive)),
    row("instruction data size", zero.instructions.map((instruction) => instruction.dataLength).join(","), positive.instructions.map((instruction) => instruction.dataLength).join(",")),
    row("transaction size", zero.transactionSize, positive.transactionSize),
    row("fee", zero.fee, positive.fee),
    (() => {
      const low = Math.min(...baselineUnits);
      const high = Math.max(...baselineUnits);
      const units = zero.computeUnitsConsumed ?? -1;
      return {
        feature: `compute units (positive: range of ${baselineUnits.length})`,
        zero: String(units),
        positive: `${low}–${high}`,
        differs: units < low || units > high,
      };
    })(),
    row("log lines", zero.logs.length, positive.logs.length),
    { feature: "logs (addresses and numbers masked)", zero: logsEqual ? "same text" : "see evidence", positive: logsEqual ? "same text" : "see evidence", differs: !logsEqual },
  ];
}

const NOTES: readonly string[] = [
  "Owner tags: in the default ring the confidential view tag of an Ed25519 owner is its Solana address, so every private output publicly names its owner's one-time address, and every transfer names its spender as owner signer. Amounts and assets stay hidden. Unlinkability rests entirely on one-time keys never touching the main wallet.",
  "Alice spends from the shielded balance of her own main key (i = 0), funded by a public deposit from that key. The rule 'the main wallet never signs for or funds a one-time key' is enforced for one-time keys: b2-core refuses to put i = 0 into any transaction that spends a one-time key, and refuses a payment from i = 0 to one of the wallet's own one-time requests (the first 32 indices).",
  "Fees: every pay and spend uses the run's sponsor as fee payer and `payer`; the spending key is the only `ownerSigners` entry and is a read-only signer that never holds lamports. The sponsor is a single shared address, which links all sponsored transactions to one service.",
  "Fail-closed checks run before signing: request prefix/version/checksum/length/ed25519 signing key, amount, own-request check, then after building: confidential default-ring circuit only, no interface transfer (the SDK's term for a public SOL/SPL deposit or withdrawal leg), no withdrawal, no SOL interface account, signer set exactly {sponsor, spending key}, fee payer = sponsor, recipient owner tags = requested addresses, no address lookup tables, main wallet absent when a one-time key spends.",
  "Networking: b2-core installs a loopback-only fetch for the SDK (RPC, Photon, prover) and refuses non-loopback endpoints before connecting. The local prover runs with auto-download disabled; `scripts/localnet.sh` prefetches the four circuit keys used here (transfer_confidential 1x2, 1x4, 2x2, 2x4) and checks them against pinned SHA-256 values that also appear in the verified prover binary.",
  "The zolana CLI itself downloads the pinned localnet artifacts (programs, Photon, prover, surfpool, account snapshot) from GitHub during `scripts/localnet.sh start` and checks their hashes; the CLI binary is checked against the release SHA256SUMS. During the tests surfpool runs --offline; sampling every TCP connection while the suite ran showed the test process connected only to 127.0.0.1:8899/8784/3001, and surfpool, Photon and the prover held no non-loopback connection.",
  "Evidence files contain only public data returned by the local RPC and Photon. The legend is reviewer annotation of public addresses. Mnemonics exist only in memory during the run.",
  "`publicAssetSlots: 3` in every circuit id is a fixed dimension of the transfer circuits the SDK selects (`transferCircuit` in `client/prover/assembly.js`), not a public leg; public legs are interface transfers, and every B2 transfer has none.",
  "Registration (test 6) costs the payer the registry record's rent plus fees, and publishes the owner's nullifier and viewing keys permanently. The B2 flow never registers.",
];
