import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccountRole, getAddressEncoder, type Address, type Instruction, type Signature } from "@solana/kit";
import { transactInstruction } from "@heliuslabs/spr/interface";
import { bytes32 } from "@heliuslabs/spr/keypair";
import { ProgramOwner } from "@heliuslabs/spr/program";
import {
  FileStateStore,
  VAULT_PROGRAM_ID,
  B2Keys,
  B2Wallet,
  connect,
  endpointsFromEnv,
  sendPreparedVault,
  sendVaultInstruction,
  vaultAuthority,
  vaultReleaseInstruction,
  type DepositorView,
  type FoundVaultUtxo,
  type NetworkRequest,
  type VaultBuilt,
  type B2Connection,
} from "b2-core";
import { countingSigner, freshMnemonics, type CountingSigner, type RunMnemonics } from "../helpers/actors.js";
import { airdrop, depositToMain } from "../helpers/chain.js";
import { EvidenceRecorder, containsBytes, rawBytes, type Evidence } from "../helpers/evidence.js";
import { Blocked, Report, type SignatureRef } from "../helpers/report.js";
import { refusal as refuse, sanitize, type Refusal } from "../helpers/refusal.js";
import { observeVaultSpend } from "../helpers/vault-observer.js";

const execFileAsync = promisify(execFile);
const ROOT = new URL("../..", import.meta.url).pathname;
const VAULT_DIR = join(ROOT, "programs", "vault");
const EVIDENCE_DIR = join(ROOT, "evidence", "m2");
const SECTION_PATH = join(EVIDENCE_DIR, "report-section.md");

const SOL = 1_000_000_000n;
const VAULT_AMOUNT = 150_000_000n;
const REJECTION_AMOUNTS = { wrongSecretAndTamper: 50_000_000n, directSpend: 60_000_000n } as const;
const LINKAGE_AMOUNTS = { dave: 110_000_000n, erin: 220_000_000n, frank: 330_000_000n } as const;
const LATE_DEPOSIT = 44_000_000n;

const addressEncoder = getAddressEncoder();
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

interface Run {
  conn: B2Connection;
  requests: NetworkRequest[];
  sponsor: CountingSigner;
  m: RunMnemonics;
  recorder: EvidenceRecorder;
  report: Report;
  wallets: B2Wallet[];
  gatePassed: boolean;
  vaultTag?: Address;
  alice?: B2Wallet;
  bob?: B2Wallet;
  aliceMain?: Address;
  bobMain?: Address;
  deposit?: { evidence: Evidence; built: VaultBuilt; view: DepositorView };
  release?: { evidence: Evidence; built: VaultBuilt; utxo: FoundVaultUtxo; changeIndex: number };
  spentUtxo?: FoundVaultUtxo;
  tempDirs: string[];
}

let run: Run;

async function open(mnemonic: string, options: { connection?: B2Connection; store?: FileStateStore } = {}): Promise<B2Wallet> {
  const wallet = await B2Wallet.open({
    mnemonic,
    connection: options.connection ?? run.conn,
    sponsor: run.sponsor.signer,
    ...(options.store ? { store: options.store } : {}),
  });
  run.wallets.push(wallet);
  return wallet;
}

async function capture(signature: Signature | string, test: string, label: string): Promise<Evidence> {
  return run.recorder.capture(signature as Signature, test, label);
}

function ref(entry: Evidence): SignatureRef {
  return { label: entry.label, signature: entry.signature, file: entry.file };
}

function ownerTags(entry: Evidence): string[] {
  return entry.shielded.flatMap((event) => event.outputs.map((output) => output.ownerTag));
}

function requireGate(): void {
  if (!run.gatePassed) throw new Blocked("not run: the gate (test 1) did not pass, which is a STOP condition");
}

async function refusal(attempt: Promise<unknown>): Promise<Refusal> {
  return refuse(attempt, run.recorder.roles);
}

function leakOf(entry: Evidence): string {
  const role = (address: string) => run.recorder.roles.get(address) ?? "pool/program account";
  return (
    `${entry.label}: fee payer ${role(entry.feePayer)}; signers ${entry.signers.map(role).join(", ")}; ` +
    `owner tags [${ownerTags(entry).map(role).join(", ") || "none"}]; programs ${[...new Set(entry.instructions.map((instruction) => instruction.programId))].map((program) => run.recorder.roles.get(program) ?? program.slice(0, 6)).join(", ")}`
  );
}

describe("b2-core milestone 2 on localnet: shared vault, release by secret", () => {
  beforeAll(async () => {
    const requests: NetworkRequest[] = [];
    const conn = await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => requests.push(entry) });
    const recorder = new EvidenceRecorder(conn, EVIDENCE_DIR);
    await recorder.reset();
    const report = new Report({ evidenceLink: "evidence/m2", heading: "###" });
    run = { conn, requests, sponsor: await countingSigner(), m: freshMnemonics(), recorder, report, wallets: [], gatePassed: false, tempDirs: [] };

    report.plan("1", "Gate: unmodified base program", "The unmodified timelock escrow (cli-v0.10.0) builds standalone and its lock then withdraw flow passes on localnet.");
    report.plan("2", "Deposit and release", "Alice deposits to the vault with Bob's request; a fresh mnemonic-only Bob client finds the vault UTXO, releases it to his i=2 with the sponsor paying, sees the exact amount, then spends it onward privately.");
    report.plan("3", "Release signers", "The release is signed only by the sponsor; Alice's address and both main wallets appear nowhere in it.");
    report.plan("4", "Rejections", "Wrong secret, second release, outputs changed after proving, zero-amount deposit, a UTXO not owned by the vault, and spending a vault UTXO directly through the pool are all refused.");
    report.plan("5", "Linkage (evidence)", "With three deposits then one release, a public-data observer lists the release's candidate deposits and why any are excluded; with one depositor's private view it says correctly whether that deposit was released.");
    report.plan("6", "Public data (evidence)", "For a deposit and a release: every public item, asset and amount visibility, transaction bytes, compute units, and proof times for the program and privacy proofs.");

    const funded = await airdrop(conn, run.sponsor.address, 50n * SOL);
    const fundedEvidence = await capture(funded.signature, "0", "airdrop-sponsor");
    recorder.annotate(run.sponsor.address, "sponsor");
    recorder.annotate(fundedEvidence.feePayer, "localnet faucet (airdrops)");
    const vault = await vaultAuthority(VAULT_PROGRAM_ID);
    run.vaultTag = vault.pda;
    recorder.annotate(vault.pda, "vault PDA");
    recorder.annotate(VAULT_PROGRAM_ID, "vault program");
    recorder.annotate("ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW", "shielded pool");
    recorder.annotate("2ehy1rrRKT3KEVNN6pLmHeiUedwazPZezXXhwaLjCt5G", "timelock escrow (base)");
    recorder.annotate("11111111111111111111111111111111", "System Program");
    recorder.annotate(conn.client.tree, "pool tree account");
  });

  afterAll(async () => {
    for (const wallet of run.wallets) wallet.destroy();
    for (const dir of run.tempDirs) await rm(dir, { recursive: true, force: true });
    await run.recorder.writeLegend();
    const rows = run.report.rows;
    const statusOf = (ids: readonly string[]) => ids.map((id) => `${id}: ${rows.find((row) => row.id === id)?.status ?? "?"}`).join(", ");
    const header = [
      "## Milestone 2 · shared vault, release by secret",
      "",
      `Summary: acceptance tests ${statusOf(["1", "2", "3", "4"])}; evidence tests ${statusOf(["5", "6"])}. ` +
        (run.gatePassed ? "The gate passed, so no STOP condition was hit." : "The gate did not pass: STOP."),
      "",
      `Generated on ${new Date().toISOString()}. Localnet only; ${run.requests.length} requests from the TypeScript clients, ` +
        `${run.requests.filter((entry) => !entry.loopback).length} non-loopback. Evidence: ${run.recorder.entries.length} transaction files in ` +
        "[`evidence/m2/`](evidence/m2/), the linkage observer in [`evidence/m2/linkage.json`](evidence/m2/linkage.json), the legend in " +
        "[`evidence/m2/legend.json`](evidence/m2/legend.json).",
    ].join("\n");
    run.report.environment("Vault program", `${VAULT_PROGRAM_ID} (programs/vault/program), vault PDA seeds [b"vault"] = ${run.vaultTag}`);
    run.report.environment("Base", "zolana cli-v0.10.0 (c16997e04f804cc7fe09e69529b062788cd89dcc) sdk-tests/timelock-escrow/program, Apache-2.0");
    run.report.environment("Crates", "spr-* 0.10.0, spr-hasher 0.8.0, xark 0.3.1, light-program-profiler 0.1.1 (crates.io); Rust 1.98.1; platform tools v1.54");
    run.report.environment("Circuits", "`zolana zk compile --test --skip-wasm`; the program is built with `--features test-keys` (insecure, fixed public seed)");
    run.report.environment("TypeScript", "@heliuslabs/spr 0.9.0-alpha; the program builder and prover run in `vault-prover` (native Rust) instead of wasm");
    for (const note of NOTES) run.report.note(note);
    await run.report.write(SECTION_PATH, header);
  });

  it("1 · gate: the unmodified base program locks then withdraws on localnet", async () => {
    await run.report.run("1", async () => {
      const pinned = (await readFile(join(VAULT_DIR, "base", "UPSTREAM.sha256"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => line.split(/\s+/) as [string, string]);
      const changed: string[] = [];
      for (const [hash, file] of pinned) {
        const actual = createHash("sha256").update(await readFile(join(VAULT_DIR, "base", file))).digest("hex");
        if (actual !== hash) changed.push(file);
      }
      if (changed.length > 0) throw new Blocked(`STOP: base/ differs from upstream in ${changed.join(", ")}`);

      const resultPath = join(VAULT_DIR, "target", "results", "gate.json");
      await rm(resultPath, { force: true });
      let output = "";
      try {
        const { stdout, stderr } = await execFileAsync("cargo", ["test", "--release", "-p", "vault-tests", "--test", "gate", "--", "--nocapture"], {
          cwd: VAULT_DIR,
          env: process.env,
          maxBuffer: 32 * 1024 * 1024,
          timeout: 900_000,
        });
        output = `${stdout}\n${stderr}`;
      } catch (error) {
        const failure = error as { stdout?: string; stderr?: string };
        throw new Blocked(`STOP: the base lock/withdraw flow failed: ${`${failure.stdout ?? ""}\n${failure.stderr ?? ""}`.slice(-1500)}`);
      }
      expect(output).toContain("test base_escrow_then_withdraw ... ok");
      const result = JSON.parse(await readFile(resultPath, "utf8")) as {
        lockAmount: number;
        balanceAfterEscrow: number;
        balanceAfterWithdraw: number;
        signatures: { label: string; signature: string }[];
      };
      const refs: SignatureRef[] = [];
      for (const { label, signature } of result.signatures) refs.push(ref(await capture(signature, "1", `gate-${label}`)));
      const escrow = run.recorder.entries.find((entry) => entry.label === "gate-escrow")!;
      const withdraw = run.recorder.entries.find((entry) => entry.label === "gate-withdraw")!;
      expect(escrow.err).toBeNull();
      expect(withdraw.err).toBeNull();
      expect(escrow.instructions.map((instruction) => instruction.programId)).toContain("2ehy1rrRKT3KEVNN6pLmHeiUedwazPZezXXhwaLjCt5G");
      run.gatePassed = true;
      return {
        actual:
          `base/src is byte-identical to upstream (${pinned.length} files, including the verifiers zolana zk compile regenerated). ` +
          `Lock ${result.lockAmount} lamports then withdraw: creator balance ${result.balanceAfterEscrow + result.lockAmount} → ${result.balanceAfterEscrow} → ${result.balanceAfterWithdraw}; the escrow is gone after withdraw.`,
        signatures: refs,
        leakage: [escrow, withdraw].map((entry) => `${entry.label}: signers ${entry.signers.length}, owner tags [${ownerTags(entry).map((tag) => tag.slice(0, 6)).join(", ")}]`).join("; "),
      };
    });
  });

  it("2 · deposit to the vault and release by secret", async () => {
    await run.report.run("2", async () => {
      requireGate();
      const { m, recorder } = run;
      const requester = await open(m.bob);
      const bobRequest = await requester.vaultRequest(1);
      run.bobMain = requester.mainAddress;
      recorder.annotate(requester.mainAddress, "bob main (i=0)");
      recorder.annotate(requester.receiveAddress(1), "bob one-time (i=1, request key)");
      recorder.annotate(requester.receiveAddress(2), "bob one-time (i=2)");

      const alice = await open(m.alice);
      run.alice = alice;
      run.aliceMain = alice.mainAddress;
      recorder.annotate(alice.mainAddress, "alice main (i=0)");
      await capture((await airdrop(run.conn, alice.mainAddress, 5n * SOL)).signature, "2", "airdrop-alice-main");
      await capture((await depositToMain(run.conn, m.alice, 3n * SOL)).signature, "2", "alice-deposit-to-pool");
      await alice.sync([0]);

      const deposited = await alice.vaultDeposit(bobRequest, VAULT_AMOUNT);
      const depositEvidence = await capture(deposited.signature, "2", "alice-vault-deposit");
      expect(depositEvidence.err).toBeNull();
      expect([...depositEvidence.signers].sort()).toEqual([run.sponsor.address, alice.mainAddress].sort());
      expect(ownerTags(depositEvidence)).toContain(run.vaultTag);
      run.deposit = { evidence: depositEvidence, built: deposited.built, view: deposited.depositorView };

      // A fresh client: new connection, empty state, nothing but the mnemonic.
      const stateDir = await mkdtemp(join(tmpdir(), "b2-m2-bob-"));
      run.tempDirs.push(stateDir);
      const bob = await open(m.bob, { connection: await connect({ endpoints: endpointsFromEnv(), onRequest: (entry) => run.requests.push(entry) }), store: new FileStateStore(stateDir) });
      run.bob = bob;
      const found = await bob.findVaultUtxos([1]);
      expect(found).toHaveLength(1);
      expect(found[0]!.amount).toBe(VAULT_AMOUNT);
      expect(found[0]!.spent).toBe(false);
      expect(found[0]!.signature).toBe(deposited.signature);

      const released = await bob.vaultRelease(found[0]!, { to: 2 });
      const releaseEvidence = await capture(released.signature, "2", "bob-vault-release-to-i2");
      expect(releaseEvidence.err).toBeNull();
      recorder.annotate(bob.receiveAddress(released.change.index), `bob one-time (i=${released.change.index}, release change key)`);
      run.release = { evidence: releaseEvidence, built: released.built, utxo: found[0]!, changeIndex: released.change.index };
      expect(released.payout).toEqual({ index: 2, amount: VAULT_AMOUNT, utxoHash: released.payout.utxoHash });
      expect(released.change.amount, "a full release keeps a zero change").toBe(0n);
      expect(ownerTags(releaseEvidence)).toEqual([requester.receiveAddress(2), run.vaultTag]);
      const releasedBalance = bob.balance(2);
      expect(releasedBalance).toBe(VAULT_AMOUNT);

      const carol = await open(m.carol);
      recorder.annotate(carol.receiveAddress(1), "carol one-time (i=1)");
      const spent = await bob.spend(2, carol.request(1));
      const spendEvidence = await capture(spent.signature, "2", "bob-i2-spends-to-carol");
      await carol.sync([1]);
      expect(carol.balance(1)).toBe(VAULT_AMOUNT);

      const after = await bob.findVaultUtxos([1]);
      expect(after.map((utxo) => utxo.spent)).toEqual([true]);
      run.spentUtxo = after[0]!;

      return {
        actual:
          `Alice deposited ${VAULT_AMOUNT} lamports to the vault PDA for Bob's i=1 vault request. A fresh Bob client found exactly 1 vault UTXO of ${VAULT_AMOUNT} ` +
          `by the vault tag and trial decryption, released it to i=2 with only the sponsor signing (outputs: the payout, and a zero change vault UTXO for i=${released.change.index}), ` +
          `saw ${releasedBalance} at i=2, and spent it to Carol's request (Carol sees ${carol.balance(1)}). The UTXO now shows as spent.`,
        signatures: [ref(depositEvidence), ref(releaseEvidence), ref(spendEvidence)],
        leakage: [depositEvidence, releaseEvidence, spendEvidence].map(leakOf).join(".\n"),
      };
    });
  });

  it("3 · the release is signed by the sponsor alone; Alice and both mains are absent", async () => {
    await run.report.run("3", async () => {
      requireGate();
      const release = run.release!.evidence;
      expect(release.signers).toEqual([run.sponsor.address]);
      expect(release.feePayer).toBe(run.sponsor.address);
      expect((release.message as { header: { numRequiredSignatures: number } }).header.numRequiredSignatures).toBe(1);

      const absent: Record<string, Address> = {
        "Alice main (i=0, the depositor)": run.aliceMain!,
        "Bob main (i=0)": run.bobMain!,
      };
      const checks: string[] = [];
      for (const mnemonic of [run.m.alice, run.m.bob]) {
        const keys = await B2Keys.fromMnemonic(mnemonic);
        try {
          const main = keys.mainKeypair();
          const needles = {
            signing: new Uint8Array(addressEncoder.encode(keys.mainAddress())),
            viewing: main.viewingPublicKey().toBytes(),
            nullifier: main.nullifierPublicKey(),
            ownerHash: main.ownerHash(),
          };
          for (const [name, needle] of Object.entries(needles)) {
            expect(containsBytes(rawBytes(release), needle), `${name} of a main wallet in the release`).toBe(false);
          }
        } finally {
          keys.destroy();
        }
      }
      for (const [name, address] of Object.entries(absent)) {
        expect(release.accounts.map((account) => account.address)).not.toContain(address);
        expect(ownerTags(release)).not.toContain(address);
        expect(JSON.stringify(release.innerInstructions)).not.toContain(address);
        checks.push(name);
      }
      // Bob's request key never appears as an address either: the request publishes only its viewing key.
      const requestKey = [...run.recorder.roles.entries()].find(([, role]) => role.startsWith("bob one-time (i=1"))?.[0];
      expect(release.accounts.map((account) => account.address)).not.toContain(requestKey);
      expect(ownerTags(release)).not.toContain(requestKey);

      return {
        actual:
          `Release ${release.signature.slice(0, 8)}…: 1 required signature, the sponsor's, which is also fee payer. ${checks.join(" and ")} appear in no account, ` +
          "owner tag, inner instruction or raw byte (signing key, viewing key, nullifier key and owner hash all checked). Bob's request key (i=1) does not appear either.",
        signatures: [ref(release)],
        leakage: leakOf(release),
      };
    });
  });

  it("4 · rejections", async () => {
    await run.report.run("4", async () => {
      requireGate();
      const alice = run.alice!;
      const bob = run.bob!;
      const vault = await vaultAuthority(VAULT_PROGRAM_ID);
      const rows: { case: string; result: Refusal; note: string }[] = [];
      const refs: SignatureRef[] = [];
      const annotate = (index: number, what: string) => run.recorder.annotate(bob.receiveAddress(index), `bob one-time (i=${index}, ${what})`);

      // Fresh vault UTXOs for the cases that need an unspent one; the wallet hands out the indices.
      const first = await bob.issueVaultRequest();
      const second = await bob.issueVaultRequest();
      annotate(first.index, "vault request");
      annotate(second.index, "vault request");
      refs.push(ref(await capture((await alice.vaultDeposit(first.request, REJECTION_AMOUNTS.wrongSecretAndTamper)).signature, "4", `alice-vault-deposit-for-bob-i${first.index}`)));
      refs.push(ref(await capture((await alice.vaultDeposit(second.request, REJECTION_AMOUNTS.directSpend)).signature, "4", `alice-vault-deposit-for-bob-i${second.index}`)));
      const [utxo3] = await bob.findVaultUtxos([first.index]);
      const [utxo5] = await bob.findVaultUtxos([second.index]);
      expect(utxo3?.spent).toBe(false);
      expect(utxo5?.spent).toBe(false);

      // a. Wrong secret: an attacker's guess for Bob's first vault UTXO.
      const guess = new Uint8Array(32);
      crypto.getRandomValues(guess.subarray(1));
      rows.push({
        case: "a. wrong secret",
        result: await refusal(bob.prepareVaultRelease(utxo3!, { secret: guess })),
        note: "No proof exists: the release circuit requires Poseidon(TAG_CLAIM, secret) = claim, so witness generation fails before any proof or transaction.",
      });
      rows.at(-1)!.note += ` Error: ${rows.at(-1)!.result.detail.slice(0, 160)}`;

      // b. Second release of the UTXO test 2 already released.
      const spent = run.spentUtxo!;
      const viaWallet = await refusal(bob.vaultRelease(spent));
      const lowLevel = await refusal(
        bob.prepareVaultRelease(spent).then((prepared) => sendPreparedVault(run.conn, prepared)),
      );
      const probe = async (nullifier: Uint8Array) =>
        run.conn.client.getNonInclusionProofs(run.conn.client.tree, [bytes32(nullifier)]).then(
          () => "a non-inclusion proof",
          (error: unknown) => `refusal (${sanitize(error instanceof Error ? error.message : String(error)).slice(0, 120)})`,
        );
      const fresh = new Uint8Array(32);
      crypto.getRandomValues(fresh.subarray(1));
      const [spentProbe, freshProbe] = [await probe(spent.nullifier), await probe(fresh)];
      rows.push({
        case: "b. second release of the same UTXO",
        result: lowLevel,
        note:
          `b2-core refuses first (${viaWallet.code}, stage ${viaWallet.stage}); forcing the build anyway is refused at stage ${lowLevel.stage}. Error: ${lowLevel.detail.slice(0, 160)}. ` +
          `Asked directly, Photon answers the spent nullifier with ${spentProbe} and a fresh one with ${freshProbe}: the nullifier is already in the nullifier tree, so no valid spend proof exists.`,
      });

      // c. Outputs changed after proving: a valid release, then its payout altered.
      const prepared3 = await bob.prepareVaultRelease(utxo3!);
      annotate(prepared3.payout.index, "payout");
      annotate(prepared3.change.index, "change");
      const send = (transact: typeof prepared3.transact) =>
        vaultReleaseInstruction({ programId: VAULT_PROGRAM_ID, conn: run.conn, sponsor: run.sponsor.signer, proof: prepared3.programProof, transact }).then(
          (instruction) => sendVaultInstruction(run.conn, run.sponsor.signer, instruction),
        );
      const flipped = bytes32(new Uint8Array(prepared3.transact.outputs[0]!.utxoHash));
      flipped[31] = (flipped[31] ?? 0) ^ 1;
      const changedHash = await refusal(
        send({ ...prepared3.transact, outputs: prepared3.transact.outputs.map((output, index) => (index === 0 ? { ...output, utxoHash: flipped } : output)) }),
      );
      const attacker = bytes32(new Uint8Array(addressEncoder.encode(alice.mainAddress)));
      const changedOwner = await refusal(
        send({
          ...prepared3.transact,
          outputs: prepared3.transact.outputs.map((output, index) =>
            index === 0 ? { ...output, ownerTag: { kind: "inline" as const, value: attacker } } : output,
          ),
        }),
      );
      const control3 = await sendPreparedVault(run.conn, prepared3);
      refs.push(ref(await capture(control3.signature, "4", `control-untampered-release-bob-i${utxo3!.index}-to-i${prepared3.payout.index}`)));
      rows.push({
        case: "c. outputs changed after proving",
        result: changedHash.refused && changedOwner.refused ? changedHash : { ...changedHash, refused: false },
        note: `Payout commitment changed: refused at ${changedHash.stage} (${changedHash.detail.slice(0, 160)}). Payout owner tag changed: refused at ${changedOwner.stage} (${changedOwner.detail.slice(0, 160)}). The same proofs, unaltered, then landed (control).`,
      });

      // d. Zero-amount deposit.
      const zeroRequest = await bob.issueVaultRequest();
      annotate(zeroRequest.index, "vault request");
      const zeroWallet = await refusal(alice.vaultDeposit(zeroRequest.request, 0n));
      const zeroCircuit = await refusal(alice.prepareVaultDeposit(zeroRequest.request, 0n, { allowZeroAmount: true }));
      rows.push({
        case: "d. zero-amount deposit",
        result: zeroCircuit,
        note: `b2-core refuses first (${zeroWallet.code}, stage ${zeroWallet.stage}); handed to the circuit anyway it is refused at stage ${zeroCircuit.stage}. Error: ${zeroCircuit.detail.slice(0, 160)}`,
      });

      // e. A UTXO not owned by the vault: Bob's own payout note from (c), passed as the vault input.
      await bob.sync([prepared3.payout.index]);
      const payout = bob.programInputs(prepared3.payout.index)[0];
      expect(payout).toBeDefined();
      const notVault = await refusal(bob.prepareVaultRelease({ ...utxo3!, walletUtxo: payout! }));
      rows.push({
        case: "e. a UTXO not owned by the vault",
        result: notVault,
        note:
          `Bob's own payout note (owner: Bob i=${prepared3.payout.index}, no vault terms) passed as the vault input is refused at stage ${notVault.stage}. Error: ${notVault.detail.slice(0, 200)}. ` +
          "Behind that check the release circuit also binds the input's owner to the vault PDA's identity, and the program signs only for the vault PDA, so the pool would still demand the note owner's signature.",
      });

      // f. Spending a vault UTXO through the privacy program directly, without the vault program.
      const prepared5 = await bob.prepareVaultRelease(utxo5!);
      annotate(prepared5.payout.index, "payout");
      annotate(prepared5.change.index, "change");
      const direct = (ownerSigners: Address[], demote: boolean) =>
        transactInstruction({ payer: run.sponsor.signer, ownerSigners, inputTree: run.conn.client.tree, outputTree: run.conn.client.tree, data: prepared5.transact }).then(
          (instruction): Instruction => ({
            ...instruction,
            accounts: (instruction.accounts ?? []).map((meta) =>
              demote && meta.address === vault.pda ? { address: meta.address, role: AccountRole.READONLY } : meta,
            ),
          }),
        );
      const noOwner = await refusal(direct([], false).then((instruction) => sendVaultInstruction(run.conn, run.sponsor.signer, instruction)));
      const unsignedOwner = await refusal(direct([vault.pda], true).then((instruction) => sendVaultInstruction(run.conn, run.sponsor.signer, instruction)));
      const control5 = await sendPreparedVault(run.conn, prepared5);
      refs.push(ref(await capture(control5.signature, "4", `control-vault-release-bob-i${utxo5!.index}-to-i${prepared5.payout.index}`)));
      rows.push({
        case: "f. spending a vault UTXO directly through the pool",
        result: noOwner.refused && unsignedOwner.refused ? noOwner : { ...noOwner, refused: false },
        note: `The release's own valid proofs sent straight to the shielded pool: without the vault PDA as owner, refused at ${noOwner.stage} (${noOwner.detail.slice(0, 160)}); with the PDA listed but unsigned, refused at ${unsignedOwner.stage} (${unsignedOwner.detail.slice(0, 160)}). Through the vault program the same proofs landed (control).`,
      });

      run.report.section(
        "Test 4: rejections",
        [
          "| Case | Refused | Stage | Code | Detail |",
          "|------|---------|-------|------|--------|",
          ...rows.map((row) => `| ${row.case} | ${row.result.refused ? "yes" : "**no**"} | ${row.result.stage} | ${row.result.code} | ${row.note.replaceAll("|", "\\|")} |`),
          "",
          "Stages: `request`/`policy` = b2-core before any I/O or signing; `circuit` = the vault program's proof (witness generation in `vault-prover`); `prover` = the privacy pool's proof on the local prover; `program` = the chain (preflight simulation of the vault program or the shielded pool).",
        ].join("\n"),
      );
      for (const row of rows) expect(row.result.refused, row.case).toBe(true);
      return {
        actual: rows.map((row) => `${row.case}: refused at ${row.result.stage} (${row.result.code})`).join("; "),
        signatures: refs,
        leakage: `Refused attempts never land. The two control releases (i=${utxo3!.index} → i=${prepared3.payout.index}, i=${utxo5!.index} → i=${prepared5.payout.index}) leak what any release leaks: sponsor, vault PDA, recipient one-time address.`,
      };
    });
  });

  it("5 · linkage (evidence)", async () => {
    await run.report.run("5", async () => {
      requireGate();
      const bob = run.bob!;
      const views: Record<string, DepositorView> = {};
      const refs: SignatureRef[] = [];
      const depositors = [
        { name: "dave", mnemonic: run.m.dave, amount: LINKAGE_AMOUNTS.dave },
        { name: "erin", mnemonic: run.m.erin, amount: LINKAGE_AMOUNTS.erin },
        { name: "frank", mnemonic: run.m.frank, amount: LINKAGE_AMOUNTS.frank },
      ] as const;
      const requestIndex: Record<string, number> = {};
      for (const depositor of depositors) {
        const wallet = await open(depositor.mnemonic);
        run.recorder.annotate(wallet.mainAddress, `${depositor.name} main (i=0)`);
        await capture((await airdrop(run.conn, wallet.mainAddress, 2n * SOL)).signature, "5", `airdrop-${depositor.name}`);
        await capture((await depositToMain(run.conn, depositor.mnemonic, SOL)).signature, "5", `${depositor.name}-deposit-to-pool`);
        await wallet.sync([0]);
        const request = await bob.issueVaultRequest();
        requestIndex[depositor.name] = request.index;
        run.recorder.annotate(bob.receiveAddress(request.index), `bob one-time (i=${request.index}, vault request for ${depositor.name})`);
        const sent = await wallet.vaultDeposit(request.request, depositor.amount);
        refs.push(ref(await capture(sent.signature, "5", `${depositor.name}-vault-deposit-for-bob-i${request.index}`)));
        views[depositor.name] = sent.depositorView;
      }

      // Bob proves a release of Erin's deposit; a late deposit lands before he sends it.
      const [erinUtxo] = await bob.findVaultUtxos([requestIndex["erin"]!]);
      const prepared = await bob.prepareVaultRelease(erinUtxo!);
      run.recorder.annotate(bob.receiveAddress(prepared.payout.index), `bob one-time (i=${prepared.payout.index}, payout)`);
      const lateRequest = await bob.issueVaultRequest();
      run.recorder.annotate(bob.receiveAddress(lateRequest.index), `bob one-time (i=${lateRequest.index}, vault request)`);
      const late = await run.alice!.vaultDeposit(lateRequest.request, LATE_DEPOSIT);
      refs.push(ref(await capture(late.signature, "5", `alice-late-vault-deposit-for-bob-i${lateRequest.index}`)));
      const release = await sendPreparedVault(run.conn, prepared);
      const releaseEvidence = await capture(release.signature, "5", `bob-vault-release-erin-deposit-to-i${prepared.payout.index}`);
      refs.push(ref(releaseEvidence));

      const observation = await observeVaultSpend(run.conn, {
        vaultProgramId: VAULT_PROGRAM_ID,
        vaultTag: run.vaultTag!,
        signature: release.signature,
      });
      // Control: each depositor's private view (UTXO hash, blinding) against the release's nullifiers.
      const nullifierKey = ProgramOwner.nullifierKey();
      const control = Object.entries(views).map(([name, view]) => {
        const nullifier = hex(nullifierKey.nullifier(view.utxoHash as never, view.blinding as never));
        return { name, released: observation.spend.nullifiers.includes(nullifier), truth: name === "erin" };
      });
      nullifierKey.destroy();
      for (const entry of control) expect(entry.released, `control for ${entry.name}`).toBe(entry.truth);
      const lateEntry = observation.utxos.find((utxo) => utxo.signature === late.signature);
      expect(lateEntry?.status, "the late deposit").toBe("excluded");
      await writeFile(join(EVIDENCE_DIR, "linkage.json"), `${JSON.stringify({ observation, control }, null, 2)}\n`);

      const role = (address: string) => run.recorder.roles.get(address) ?? address.slice(0, 6);
      const candidates = observation.utxos.filter((utxo) => utxo.status === "candidate");
      run.report.section(
        "Test 5: linkage",
        [
          `Release under study: \`${release.signature}\`, Bob's release of Erin's deposit to his i=${prepared.payout.index}. Bob built its proofs, then Alice's late deposit landed, then the release.`,
          "",
          "#### Observer, public data only",
          "",
          "Every output tagged with the vault PDA is a vault UTXO: deposit outputs, and the change outputs of earlier releases.",
          "",
          "| Vault UTXO (leaf) | Created by | Landed before release | In the release's root | Status | Reason |",
          "|-------------------|------------|-----------------------|-----------------------|--------|--------|",
          ...observation.utxos.map(
            (utxo) =>
              `| ${utxo.leafIndex} (\`${utxo.signature.slice(0, 8)}…\`) | ${utxo.createdBy}${utxo.creatorSigners.length > 0 ? ` by ${utxo.creatorSigners.map(role).join(", ")}` : ""} | ${utxo.landedBeforeSpend ? "yes" : "no"} | ${utxo.inSpendRoot ? "yes" : "no"} | ${utxo.status} | ${utxo.reasons.join("; ") || "—"} |`,
          ),
          "",
          ...observation.facts.map((fact) => `- Fact: ${fact}`),
          ...observation.inferences.map((inference) => `- Inference: ${inference}`),
          "",
          "#### Control, with one depositor's private view",
          "",
          "A depositor knows its vault UTXO's hash and blinding, and a vault UTXO's nullifier secret is 0, so it can compute the nullifier its spend publishes.",
          "",
          "| Depositor | Script says released | Truth | Correct |",
          "|-----------|----------------------|-------|---------|",
          ...control.map((entry) => `| ${entry.name} | ${entry.released ? "yes" : "no"} | ${entry.truth ? "yes" : "no"} | ${entry.released === entry.truth ? "yes" : "**no**"} |`),
        ].join("\n"),
      );
      return {
        actual:
          `Public data: ${candidates.length} candidate vault UTXOs for the release (of ${observation.utxos.length}: ${observation.utxos.filter((utxo) => utxo.createdBy === "deposit").length} deposit outputs, ${observation.utxos.filter((utxo) => utxo.createdBy === "release").length} release change outputs). ` +
          `${lateEntry ? `The late deposit (leaf ${lateEntry.leafIndex}) is ${lateEntry.status}: ${lateEntry.reasons.join("; ") || "no exclusion"}. ` : ""}` +
          `Root calibration ${observation.calibration.consistent}/${observation.calibration.provedTransactions}. ` +
          `Control: ${control.map((entry) => `${entry.name} ${entry.released ? "released" : "not released"}`).join(", ")}, all correct.`,
        signatures: refs,
        leakage: "To the public: one of the candidate vault UTXOs was spent (amounts hidden). To a depositor: whether its own deposit was the one spent, and when.",
      };
    });
  });

  it("6 · public data of a deposit and a release (evidence)", async () => {
    await run.report.run("6", async () => {
      requireGate();
      const deposit = run.deposit!;
      const release = run.release!;
      const bobKeys = await B2Keys.fromMnemonic(run.m.bob);
      const requestViewingKey = bobKeys.receiveKeypair(1).viewingPublicKey().toBytes();
      const payoutViewingKey = bobKeys.receiveKeypair(2).viewingPublicKey().toBytes();
      const changeViewingKey = bobKeys.receiveKeypair(release.changeIndex).viewingPublicKey().toBytes();
      bobKeys.destroy();
      const amountBytes = (amount: bigint) => {
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigUint64(0, amount, true);
        return bytes;
      };
      const summarize = (entry: Evidence, built: VaultBuilt) => {
        const role = (address: string) => run.recorder.roles.get(address) ?? "pool account (nullifier PDA, tree, config)";
        const innerPrograms = new Set<string>();
        for (const group of entry.innerInstructions as { instructions: { programIdIndex: number }[] }[]) {
          for (const instruction of group.instructions) {
            const program = entry.accounts[instruction.programIdIndex]?.address;
            if (program) innerPrograms.add(program);
          }
        }
        const lamports = entry.accounts
          .filter((account) => (account.postLamports ?? 0) !== (account.preLamports ?? 0))
          .map((account) => `${role(account.address)} ${(account.postLamports ?? 0) - (account.preLamports ?? 0)}`);
        return {
          addresses: entry.accounts.map((account) => `${role(account.address)}${account.signer ? " (signer)" : ""}${account.writable ? " (writable)" : ""}`),
          ownerTags: ownerTags(entry).map(role),
          programs: [...new Set(entry.instructions.map((instruction) => instruction.programId)), ...innerPrograms].map(role),
          feePayer: role(entry.feePayer),
          assetVisible: built.interfaceTransfers.length === 0 && !built.transactFields.some((field) => /asset|mint/i.test(field)) ? "no" : "yes",
          amountVisible: lamports.every((line) => !line.startsWith("bob") && !line.startsWith("alice")) && !containsBytes(rawBytes(entry), amountBytes(VAULT_AMOUNT)) ? "no" : "yes",
          lamports,
          transactionBytes: entry.transactionSize,
          computeUnits: entry.computeUnitsConsumed,
          programProofMs: Math.round(built.programProveMs),
          privacyProofMs: Math.round(built.sppProveMs),
          requestViewingKeyInBytes: containsBytes(rawBytes(entry), requestViewingKey),
          payoutViewingKeyInBytes: containsBytes(rawBytes(entry), payoutViewingKey),
          changeViewingKeyInBytes: containsBytes(rawBytes(entry), changeViewingKey),
          nullifiers: built.nullifiers.length,
          circuit: `${built.circuit.kind} ${built.circuit.inputs}x${built.circuit.outputs}`,
        };
      };
      const d = summarize(deposit.evidence, deposit.built);
      const r = summarize(release.evidence, release.built);
      const rows: [string, string, string][] = [
        ["Fee payer", d.feePayer, r.feePayer],
        ["Signers", deposit.evidence.signers.map((signer) => run.recorder.roles.get(signer) ?? signer).join(", "), release.evidence.signers.map((signer) => run.recorder.roles.get(signer) ?? signer).join(", ")],
        ["Addresses (all accounts)", d.addresses.join("<br>"), r.addresses.join("<br>")],
        ["Owner tags of outputs", d.ownerTags.join(", "), r.ownerTags.join(", ")],
        ["Program IDs (top level and CPI)", d.programs.join(", "), r.programs.join(", ")],
        ["SPP circuit", d.circuit, r.circuit],
        ["Nullifiers published", String(d.nullifiers), String(r.nullifiers)],
        ["Asset visible", `${d.assetVisible} (no interface transfer; transact fields: ${deposit.built.transactFields.join(", ")})`, r.assetVisible],
        ["Any amount visible", `${d.amountVisible} (lamport changes: ${d.lamports.join(", ")})`, `${r.amountVisible} (lamport changes: ${r.lamports.join(", ")})`],
        ["Recipient's request viewing key in raw bytes", d.requestViewingKeyInBytes ? "**yes** (plaintext prefix of the vault output payload)" : "no", r.requestViewingKeyInBytes ? "**yes**" : "no"],
        ["Payout key (i=2) viewing key in raw bytes", d.payoutViewingKeyInBytes ? "yes" : "no", r.payoutViewingKeyInBytes ? "**yes** (plaintext prefix of the payout payload)" : "no"],
        [`Change key (i=${release.changeIndex}) viewing key in raw bytes`, d.changeViewingKeyInBytes ? "yes" : "no", r.changeViewingKeyInBytes ? "**yes** (plaintext prefix of the change payload)" : "no"],
        ["Transaction bytes", String(d.transactionBytes), String(r.transactionBytes)],
        ["Compute units", String(d.computeUnits), String(r.computeUnits)],
        ["Program proof (Xark, native) ms", String(d.programProofMs), String(r.programProofMs)],
        ["Privacy proof (local Go prover) ms", String(d.privacyProofMs), String(r.privacyProofMs)],
      ];
      run.report.section(
        "Test 6: public data",
        [
          `Deposit \`${deposit.evidence.signature}\` and release \`${release.evidence.signature}\` from test 2.`,
          "",
          "| Item | Deposit | Release |",
          "|------|---------|---------|",
          ...rows.map(([item, a, b]) => `| ${item} | ${a.replaceAll("|", "\\|")} | ${b.replaceAll("|", "\\|")} |`),
        ].join("\n"),
      );
      return {
        actual:
          `Deposit: ${d.transactionBytes} B, ${d.computeUnits} CU, program proof ${d.programProofMs} ms, privacy proof ${d.privacyProofMs} ms. ` +
          `Release: ${r.transactionBytes} B, ${r.computeUnits} CU, program proof ${r.programProofMs} ms, privacy proof ${r.privacyProofMs} ms. ` +
          `Asset visible: ${d.assetVisible}/${r.assetVisible}; amount visible: ${d.amountVisible}/${r.amountVisible}.`,
        signatures: [ref(deposit.evidence), ref(release.evidence)],
        leakage:
          `Deposit: depositor main, sponsor, vault PDA tag, and the request's viewing key${d.requestViewingKeyInBytes ? " (in the clear)" : ""}. ` +
          `Release: sponsor, vault PDA, recipient's one-time address${r.payoutViewingKeyInBytes ? " and its viewing key" : ""}, and the change key's viewing key.`,
      };
    });
  });
});

const NOTES: readonly string[] = [
  "Vault: every deposit is owned by one PDA (seeds [b\"vault\"]), so every deposit and release carries the same owner tag and the depositor's link to the recipient's address is gone. The release names only the sponsor (signer, fee payer), the vault PDA, and the recipient's fresh one-time address.",
  "Claim and secret: the recipient derives secret_i from its mnemonic (HMAC-SHA512 over one-time key i's SLIP-0010 secret, 31 bytes) and publishes claim = Poseidon(TAG_CLAIM, secret_i) with key i's viewing public key in a version-2 `b2:` request. The payer never sees the secret; the claim travels encrypted inside the vault UTXO.",
  "PDA nullifier secret = 0: whoever knows a vault UTXO's hash and blinding can compute its nullifier. The depositor knows both, so a depositor always learns when its own deposit is released (test 5 control). Releasing still requires the secret.",
  "The release circuit additionally requires the spent UTXO's owner to be the vault PDA (a public input the program derives); the pool also requires the PDA's signature, which only the vault program provides.",
  "Milestone 3 changed the release: it now has two outputs, the payout and a change vault UTXO (zero after a full release), and the wallet hands out every index once, so these tests take their request, payout and change indices from the wallet. Every vault-tagged output, including release change, counts as a vault UTXO for the observer.",
  "Viewing keys in the clear: a confidential output's payload begins with the viewing public key it is encrypted to. Since milestone 5 a vault output's is a fresh one-time key derived from a published R, so a deposit shows neither the request's nor an address's viewing key (test 6 records this); a release still publishes the payout key's viewing key, a fresh index's.",
  "TypeScript build path: `zolana zk compile` ran with the pinned `--skip-wasm`, so `vault-prover` (programs/vault/prover, native Rust) does the two jobs escrow.ts gives the wasm module: running the generated client to build the program transaction, and proving it with Xark. The TS client then follows escrow.ts: `bindProgramTransaction`, `encryptWithKeys`, `proveTransact` on the local prover, `transactCpiAccounts`, send.",
  "The base Cargo.toml differs from upstream only by dropping its monorepo-only tests and dev-dependencies; its sources are byte-identical (checked against base/UPSTREAM.sha256 in test 1).",
];
