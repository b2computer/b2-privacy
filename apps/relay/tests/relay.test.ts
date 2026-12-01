// The relay Worker under `wrangler dev`, against the local stack (validator,
// prover) whose endpoints scripts/localnet.sh exports:
//
//   bash scripts/localnet.sh run -- pnpm --filter b2-relay test
//
// Every refusal code with a crafted transaction, a real vault release paid
// by the relay, the rate limit and the daily budget tripping, and no log line
// with a network address or transaction bytes. Client addresses come from the
// documentation ranges (203.0.113.0/24, 2001:db8::/32) so a leak is unambiguous.

import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairFromBytes,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Address,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import { B2Wallet, MemoryStateStore, SOL, VAULT_PROGRAM_ID, connect, endpointsFromEnv, generateMnemonic, type B2Connection } from "b2-core";
import { airdrop } from "../../../tests/helpers/chain.ts";

const RELAY = new URL("..", import.meta.url).pathname;
const WRANGLER = join(RELAY, "node_modules", ".bin", "wrangler");
const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");
const SYSTEM = address("11111111111111111111111111111111");
const LAMPORTS = 1_000_000_000n;
const IP = (n: number) => `203.0.113.${n}`;

interface Relay {
  readonly url: string;
  readonly logs: string[];
  readonly process: ChildProcess;
}

const run = {
  conn: undefined as unknown as B2Connection,
  temp: "",
  secret: new Uint8Array(),
  relay: undefined as unknown as Address,
  relays: [] as Relay[],
  submitted: [] as string[],
  signatures: [] as string[],
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/** `wrangler dev` with the relay's secrets in a temporary env file and `vars` on top of wrangler.toml. */
async function startRelay(name: string, vars: Record<string, string>): Promise<Relay> {
  const dir = join(run.temp, name);
  const envFile = join(run.temp, `${name}.env`);
  await writeFile(envFile, `RELAY_KEYPAIR="${JSON.stringify([...run.secret])}"\nRPC_URL="${endpointsFromEnv().solanaRpcUrl}"\nRELAY_IP_SALT="relay-test-salt"\n`, { mode: 0o600 });
  const [port, inspector] = [await freePort(), await freePort()];
  const args = ["dev", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector), "--persist-to", dir, "--env-file", envFile, "--show-interactive-dev-session=false", "--log-level", "log"];
  for (const [key, value] of Object.entries(vars)) args.push("--var", `${key}:${value}`);
  const child = spawn(WRANGLER, args, { cwd: RELAY, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  const logs: string[] = [];
  const collect = (chunk: Buffer) => logs.push(...chunk.toString("utf8").split("\n").filter((line) => line.trim() !== ""));
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const relay: Relay = { url: `http://127.0.0.1:${port}`, logs, process: child };
  run.relays.push(relay);
  for (let attempt = 0; attempt < 120; attempt++) {
    const response = await fetch(`${relay.url}/v1/info`).catch(() => undefined);
    if (response?.ok) {
      logs.push("--- ready ---");
      return relay;
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`relay ${name} did not start`);
}

async function submit(relay: Relay, body: unknown, ip = IP(1)): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (typeof body === "object" && body !== null && typeof (body as { transaction?: unknown }).transaction === "string") run.submitted.push((body as { transaction: string }).transaction);
  const response = await fetch(`${relay.url}/v1/submit`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: text });
  const parsed = (await response.json()) as Record<string, unknown>;
  if (typeof parsed["signature"] === "string") run.signatures.push(parsed["signature"]);
  return { status: response.status, body: parsed, headers: response.headers };
}

const computeUnitLimit = (units: number): Instruction => {
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET, data };
};
const computeUnitPrice = (microLamports: bigint): Instruction => {
  const data = new Uint8Array(9);
  data[0] = 3;
  new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET, data };
};
const systemTransfer = (from: Address, to: Address, lamports: bigint): Instruction => {
  const data = new Uint8Array(12);
  new DataView(data.buffer).setUint32(0, 2, true);
  new DataView(data.buffer).setBigUint64(4, lamports, true);
  return { programAddress: SYSTEM, accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, { address: to, role: AccountRole.WRITABLE }], data };
};
/** A vault instruction the program refuses: its simulation fails. */
const vaultGarbage = (extra: Instruction["accounts"] = []): Instruction => ({ programAddress: VAULT_PROGRAM_ID, accounts: extra, data: new Uint8Array([0xee, 1, 2, 3]) });

async function lifetime() {
  const { value } = await run.conn.client.solanaRpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  return value;
}

/** An unsigned transaction (version 0 unless given) with `feePayer` as its fee payer. */
async function craft(feePayer: Address, instructions: readonly Instruction[], version: 0 | "legacy" = 0): Promise<Transaction> {
  const recent = await lifetime();
  return compileTransaction(
    pipe(
      createTransactionMessage({ version }),
      (message) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), message),
      (message) => setTransactionMessageLifetimeUsingBlockhash(recent, message),
      (message) => appendTransactionMessageInstructions(instructions, message),
    ),
  );
}
const wire = (transaction: Transaction) => getBase64EncodedWireTransaction(transaction) as string;

async function confirmed(signature: string): Promise<{ err: unknown }> {
  for (let poll = 0; poll < 120; poll++) {
    const { value } = await run.conn.client.solanaRpc.getSignatureStatuses([signature as never]).send();
    const status = value[0];
    if (status && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) return { err: status.err };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("not confirmed in time");
}

describe("b2 relay", () => {
  let disabled: Relay;
  let main: Relay;
  let limited: Relay;
  let budget: Relay;

  beforeAll(async () => {
    run.temp = await mkdtemp(join(tmpdir(), "b2-relay-"));
    run.conn = await connect({ endpoints: endpointsFromEnv() });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const seed = Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url");
    const pub = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
    run.secret = Uint8Array.from([...seed, ...pub]);
    run.relay = getAddressDecoder().decode(pub);
    await airdrop(run.conn, run.relay, 100n * LAMPORTS);
    [disabled, main, limited, budget] = await Promise.all([
      startRelay("disabled", {}),
      startRelay("main", { VAULT_PROGRAM_ID }),
      startRelay("limited", { VAULT_PROGRAM_ID, RELAY_IP_LIMIT_PER_HOUR: "3" }),
      // The Compute Budget program stands in for the vault: a transaction of
      // compute-budget instructions alone succeeds and costs exactly its fee.
      startRelay("budget", { VAULT_PROGRAM_ID: COMPUTE_BUDGET, RELAY_DAILY_CAP_LAMPORTS: "12000" }),
    ]);
  });

  afterAll(async () => {
    for (const relay of run.relays) relay.process.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    for (const relay of run.relays) if (relay.process.exitCode === null) relay.process.kill("SIGKILL");
    if (run.temp) await rm(run.temp, { recursive: true, force: true });
  });

  it("1 · /v1/info names the fee payer and the cost cap; no CORS headers; unknown paths and methods refused", async () => {
    const response = await fetch(`${main.url}/v1/info`, { headers: { origin: "https://example.invalid", "cf-connecting-ip": IP(2) } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ feePayer: run.relay, maxCostLamports: 10_000_000 });
    expect([...response.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual([]);
    const preflight = await fetch(`${main.url}/v1/submit`, { method: "OPTIONS", headers: { origin: "https://example.invalid", "access-control-request-method": "POST" } });
    expect(preflight.status).toBe(405);
    expect([...preflight.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual([]);
    expect((await fetch(`${main.url}/v1/submit`)).status).toBe(405);
    expect((await fetch(`${main.url}/`)).status).toBe(404);
  });

  it("2 · VAULT_PROGRAM_ID empty: every submit is NOT_ALLOWED", async () => {
    const good = wire(await craft(run.relay, [vaultGarbage()]));
    for (const body of [{ transaction: good }, { transaction: "%%%" }, "not json"]) {
      const result = await submit(disabled, body, IP(3));
      expect(result.body).toEqual({ error: "NOT_ALLOWED" });
      expect(result.status).toBe(403);
    }
  });

  it("3 · BAD_TX: unparsable bodies, a foreign fee payer, a signature present, a second signer, trailing bytes", async () => {
    const stranger = (await generateKeyPairSigner()).address;
    const other = (await generateKeyPairSigner()).address;
    const unsigned = await craft(run.relay, [vaultGarbage()]);
    const pair = await createKeyPairFromBytes(run.secret);
    const signed = await signTransaction([pair], unsigned);
    const bytes = new Uint8Array(getBase64Encoder().encode(wire(unsigned)));
    const cases: [string, unknown][] = [
      ["not JSON", "{"],
      ["no transaction field", { tx: wire(unsigned) }],
      ["not a string", { transaction: 42 }],
      ["not base64", { transaction: "not base64!" }],
      ["random bytes", { transaction: Buffer.from(crypto.getRandomValues(new Uint8Array(200))).toString("base64") }],
      ["too large", { transaction: Buffer.alloc(5000, 1).toString("base64") }],
      ["fee payer is not the relay", { transaction: wire(await craft(stranger, [vaultGarbage()])) }],
      ["already signed by the relay", { transaction: wire(signed) }],
      ["a second required signer", { transaction: wire(await craft(run.relay, [vaultGarbage([{ address: other, role: AccountRole.READONLY_SIGNER }])])) }],
      ["trailing bytes", { transaction: Buffer.from([...bytes, 0]).toString("base64") }],
    ];
    for (const [label, body] of cases) {
      const result = await submit(main, body, IP(4));
      expect(result.body, label).toEqual({ error: "BAD_TX" });
      expect(result.status, label).toBe(400);
    }
  });

  it("4 · NOT_ALLOWED: a transfer out of the fee payer, alone or beside a vault instruction; compute budget alone", async () => {
    const thief = (await generateKeyPairSigner()).address;
    const cases: [string, Instruction[]][] = [
      ["system transfer from the relay", [systemTransfer(run.relay, thief, LAMPORTS)]],
      ["vault instruction plus a transfer", [vaultGarbage(), systemTransfer(run.relay, thief, LAMPORTS)]],
      ["compute budget only", [computeUnitLimit(200_000), computeUnitPrice(1n)]],
    ];
    for (const [label, instructions] of cases) {
      const result = await submit(main, { transaction: wire(await craft(run.relay, instructions)) }, IP(5));
      expect(result.body, label).toEqual({ error: "NOT_ALLOWED" });
      expect(result.status, label).toBe(403);
    }
  });

  it("5 · SEND_FAILED: a vault instruction whose simulation fails; unversioned and version 0", async () => {
    for (const version of ["legacy", 0] as const) {
      const result = await submit(main, { transaction: wire(await craft(run.relay, [computeUnitLimit(100_000), vaultGarbage()], version)) }, IP(6));
      expect(result.body, String(version)).toEqual({ error: "SEND_FAILED" });
      expect(result.status).toBe(502);
    }
  });

  it("6 · TOO_EXPENSIVE: a priority fee above MAX_COST_LAMPORTS, which spends none of the budget", async () => {
    // 1,000,000 compute units at 20,000,000 micro-lamports each: 20,000,000 lamports of priority fee.
    const transaction = await craft(run.relay, [computeUnitLimit(1_000_000), computeUnitPrice(20_000_000n)]);
    const result = await submit(budget, { transaction: wire(transaction) }, IP(7));
    expect(result.body).toEqual({ error: "TOO_EXPENSIVE" });
    expect(result.status).toBe(422);
  });

  it("7 · daily cap: 12,000 lamports allow two 5,000-lamport transactions, which land, then relay_unavailable", async () => {
    const before = await run.conn.client.getBalance(run.relay);
    const signatures: string[] = [];
    for (const units of [200_001, 200_002]) {
      const result = await submit(budget, { transaction: wire(await craft(run.relay, [computeUnitLimit(units)])) }, IP(8));
      expect(result.status).toBe(200);
      expect(typeof result.body["signature"]).toBe("string");
      signatures.push(result.body["signature"] as string);
    }
    for (const signature of signatures) expect((await confirmed(signature)).err).toBeNull();
    expect(before - (await run.conn.client.getBalance(run.relay))).toBe(10_000n);
    const third = await submit(budget, { transaction: wire(await craft(run.relay, [computeUnitLimit(200_003)])) }, IP(9));
    expect(third.body).toEqual({ error: "relay_unavailable" });
    expect(third.status).toBe(503);
  });

  it("8 · rate limit: three submits per hour from one address, then rate_limited; other addresses and IPv6 /64s count apart", async () => {
    const transaction = wire(await craft(run.relay, [vaultGarbage()]));
    for (let attempt = 0; attempt < 3; attempt++) expect((await submit(limited, { transaction }, IP(10))).body).toEqual({ error: "SEND_FAILED" });
    const fourth = await submit(limited, { transaction }, IP(10));
    expect(fourth.body).toEqual({ error: "rate_limited" });
    expect(fourth.status).toBe(429);
    expect((await submit(limited, { transaction }, IP(11))).body).toEqual({ error: "SEND_FAILED" });
    // Four addresses in one IPv6 /64 share a counter.
    const v6 = ["2001:db8:1:2::a", "2001:db8:1:2::b", "2001:db8:1:2:ffff::c", "2001:0db8:0001:0002::d"];
    const results = [];
    for (const ip of v6) results.push((await submit(limited, { transaction }, ip)).body);
    expect(results).toEqual([{ error: "SEND_FAILED" }, { error: "SEND_FAILED" }, { error: "SEND_FAILED" }, { error: "rate_limited" }]);
    expect((await submit(limited, { transaction }, "2001:db8:1:3::a")).body).toEqual({ error: "SEND_FAILED" });
  });

  it("9 · a real vault release with the relay as fee payer goes through and confirms", async () => {
    // A fresh seed with one shield into its vault address, paid by a test sponsor.
    const sponsor = await generateKeyPairSigner();
    const source = await generateKeyPairSigner();
    await airdrop(run.conn, sponsor.address, 5n * LAMPORTS);
    await airdrop(run.conn, source.address, LAMPORTS);
    const mnemonic = generateMnemonic();
    const funding = await B2Wallet.open({ mnemonic, connection: run.conn, sponsor, store: new MemoryStateStore() });
    await funding.shield({ from: source, asset: SOL, amount: 20_000_000n });
    funding.destroy();

    // The same seed with the relay as its sponsor: the wallet builds and checks the release; nothing signs it here.
    const wallet = await B2Wallet.open({ mnemonic, connection: run.conn, sponsor: createNoopSigner(run.relay), store: new MemoryStateStore() });
    try {
      const utxo = (await wallet.vaultUtxos()).find((entry) => !entry.spent && entry.amount === 20_000_000n);
      if (!utxo) throw new Error("the shield's vault UTXO was not found");
      const prepared = await wallet.prepareVaultRelease(utxo, { amount: 5_000_000n });
      expect(prepared.built.feePayer).toBe(run.relay);
      expect(prepared.built.signers).toEqual([run.relay]);
      const recent = await lifetime();
      const transaction = compileTransaction(
        pipe(
          createTransactionMessage({ version: 1 }),
          (message) => setTransactionMessageFeePayerSigner(createNoopSigner(run.relay), message),
          (message) => setTransactionMessageLifetimeUsingBlockhash(recent, message),
          (message) => setTransactionMessageConfig({ computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 64 * 1024 * 1024 }, message),
          (message) => appendTransactionMessageInstructions([...(prepared.preInstructions ?? []), prepared.instruction], message),
        ),
      );
      expect(Object.values(transaction.signatures)).toEqual([null]);
      const before = await run.conn.client.getBalance(run.relay);
      const result = await submit(main, { transaction: wire(transaction) }, IP(12));
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const signature = result.body["signature"] as string;
      expect(new Uint8Array(getBase58Encoder().encode(signature)).length).toBe(64);
      expect((await confirmed(signature)).err).toBeNull();
      const landed = await run.conn.client.solanaRpc.getTransaction(signature as never, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send();
      expect(landed?.transaction.message.accountKeys[0]).toBe(run.relay);
      expect(landed?.meta?.err).toBeNull();
      const cost = before - (await run.conn.client.getBalance(run.relay));
      expect(cost > 0n && cost <= 10_000_000n, `cost ${cost}`).toBe(true);
    } finally {
      wallet.destroy();
    }
  });

  it("10 · no log line holds a network address, a transaction or a signature", async () => {
    // wrangler's own banner names the address the dev server listens on, not a client's.
    const banner = /^\[wrangler:info\] Ready on http:\/\/127\.0\.0\.1:\d+$/;
    const lines = run.relays.flatMap((relay) => relay.logs.slice(relay.logs.indexOf("--- ready ---") + 1)).filter((line) => !banner.test(line.trim()));
    expect(lines.length).toBeGreaterThan(0);
    const ipv4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
    const ipv6 = /\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,7}\b/i;
    const secrets = [...run.submitted.filter((entry) => entry.length >= 16), ...run.submitted.filter((entry) => entry.length >= 16).map((entry) => Buffer.from(entry, "base64").toString("hex")), ...run.signatures];
    const leaks = lines.filter((line) => ipv4.test(line) || ipv6.test(line) || line.includes("2001:db8") || secrets.some((entry) => line.includes(entry.slice(0, 16))));
    expect(leaks).toEqual([]);
    expect(run.submitted.length).toBeGreaterThan(10);
  });
});
