// The relay's stopgap limits, with no network: the Worker's fetch handler
// called directly, its Durable Object in memory and the RPC faked.
//
//   pnpm --filter b2-relay test:unit
//
// T1 the fee payer's balance floor, T2 the rolling 24-hour fee cap, T3 the
// per-address hourly limit, T4 no raw address in storage, logs or answers.

import { createHash, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
} from "@solana/kit";
import worker, { LIMIT_DEFAULTS } from "../../src/index.ts";
import { Ledger } from "../../src/ledger.ts";
import type { DurableObjectStorage, Env } from "../../src/types.ts";

const VAULT = "E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6";
const SALT = "per-deploy-test-salt";
const FEE = 5_000;
const IP = (n: number) => `203.0.113.${n}`;

/** A Durable Object storage in memory, recording every key and value written. */
class MemoryStorage implements DurableObjectStorage {
  readonly map = new Map<string, unknown>();
  readonly written: string[] = [];
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return this.map.get(key) as T | undefined;
  }
  async put(entries: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(entries)) {
      this.map.set(key, structuredClone(value));
      this.written.push(`${key}=${JSON.stringify(value)}`);
    }
  }
  async delete(keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) if (this.map.delete(key)) count++;
    return count;
  }
  async list<T>(options: { prefix: string }): Promise<Map<string, T>> {
    return new Map([...this.map].filter(([key]) => key.startsWith(options.prefix)) as [string, T][]);
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(time: number): Promise<void> {
    this.alarm = time;
  }
}

function setup(vars: Partial<Record<string, string>> = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const relay = getAddressDecoder().decode(pub) as Address;
  const storage = new MemoryStorage();
  const ledger = new Ledger({ storage });
  const env = {
    RELAY_KEYPAIR: JSON.stringify([...seed, ...pub]),
    RPC_URL: "https://rpc.invalid",
    RELAY_IP_SALT: SALT,
    VAULT_PROGRAM_ID: VAULT,
    LEDGER: { idFromName: () => ({ toString: () => "ledger" }), get: () => ({ fetch: (input: string, init?: RequestInit) => ledger.fetch(new Request(input, init)) }) },
    ...vars,
  } as unknown as Env;
  const rpc = { balance: 1_000_000_000, sent: 0, methods: [] as string[] };
  vi.stubGlobal("fetch", async (_input: string, init?: RequestInit) => {
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    rpc.methods.push(method);
    const reply = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { headers: { "content-type": "application/json" } });
    if (method === "getBalance") return reply({ context: { slot: 1 }, value: rpc.balance });
    if (method === "simulateTransaction") return reply({ context: { slot: 1 }, value: { err: null, accounts: [{ lamports: rpc.balance - FEE }] } });
    if (method === "sendTransaction") {
      rpc.sent++;
      rpc.balance -= FEE;
      return reply((params[0] as string).slice(0, 8));
    }
    return new Response("{}", { status: 400 });
  });
  const transaction = getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayerSigner(createNoopSigner(relay), message),
        (message) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 0n }, message),
        (message) => appendTransactionMessageInstructions([{ programAddress: VAULT as Address, data: new Uint8Array([2, 1, 2, 3]) }], message),
      ),
    ),
  );
  const submit = async (ip = IP(1)) => {
    const response = await worker.fetch(new Request("https://relay.invalid/v1/submit", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ transaction }) }), env);
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, text: JSON.stringify(Object.fromEntries(response.headers)) };
  };
  return { env, rpc, storage, submit };
}

describe("relay stopgap limits", () => {
  const logged: string[] = [];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("the defaults are a 0.01 SOL balance floor, 0.05 SOL of fees per 24 h and 20 submissions per address per hour", () => {
    expect(LIMIT_DEFAULTS).toMatchObject({ RELAY_MIN_BALANCE_LAMPORTS: 10_000_000n, RELAY_DAILY_CAP_LAMPORTS: 50_000_000n, RELAY_IP_LIMIT_PER_HOUR: 20n });
  });

  it("T1 · a fee payer below the balance floor: 503 relay_unavailable, and no transaction is sent", async () => {
    const { rpc, submit } = setup();
    rpc.balance = 9_999_999;
    const result = await submit();
    expect(result.status).toBe(503);
    expect(result.body).toEqual({ error: "relay_unavailable" });
    expect(rpc.sent).toBe(0);
    expect(rpc.methods).not.toContain("sendTransaction");
    rpc.balance = 10_000_000;
    expect((await submit()).status).toBe(200);
    expect(rpc.sent).toBe(1);
  });

  it("T2 · fees paid in the last 24 h at the cap: 503 relay_unavailable; the window rolls", async () => {
    const { rpc, submit } = setup({ RELAY_DAILY_CAP_LAMPORTS: String(2 * FEE) });
    expect((await submit(IP(2))).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-01T20:00:00Z"));
    expect((await submit(IP(3))).status).toBe(200);
    const atCap = await submit(IP(4));
    expect(atCap.status).toBe(503);
    expect(atCap.body).toEqual({ error: "relay_unavailable" });
    expect(rpc.sent).toBe(2);
    // A new UTC day is not a new window: the second fee still counts until 20:00 tomorrow.
    vi.setSystemTime(new Date("2026-12-02T10:30:00Z"));
    expect((await submit(IP(5))).status).toBe(200);
    expect((await submit(IP(6))).body).toEqual({ error: "relay_unavailable" });
    vi.setSystemTime(new Date("2026-12-02T20:30:00Z"));
    expect((await submit(IP(7))).status).toBe(200);
    expect(rpc.sent).toBe(4);
  });

  it("T3 · the 20th submission from one address within an hour succeeds, the 21st is 429 rate_limited; others and a later hour are not", async () => {
    const { rpc, submit } = setup();
    for (let index = 1; index <= 20; index++) {
      const result = await submit(IP(8));
      expect(result.status, `submission ${index}`).toBe(200);
      vi.setSystemTime(Date.now() + 60_000);
    }
    const twentyFirst = await submit(IP(8));
    expect(twentyFirst.status).toBe(429);
    expect(twentyFirst.body).toEqual({ error: "rate_limited" });
    expect(rpc.sent).toBe(20);
    expect((await submit(IP(9))).status).toBe(200);
    // An hour after the first one, the oldest submission has left the window.
    vi.setSystemTime(new Date("2026-12-01T11:00:01Z"));
    expect((await submit(IP(8))).status).toBe(200);
    expect((await submit(IP(8))).status).toBe(429);
  });

  it("T4 · no stored key or value, log line or answer holds a raw address; the stored form is the salted hash", async () => {
    const { storage, submit } = setup({ RELAY_IP_LIMIT_PER_HOUR: "1" });
    const answers: string[] = [];
    for (const ip of [IP(10), IP(10), "2001:db8:1:2::a"]) {
      const result = await submit(ip);
      answers.push(JSON.stringify(result.body), result.text);
    }
    const stored = [...storage.map.keys(), ...storage.written];
    const raw = /203\.0\.113\.|2001:db8/i;
    expect(stored.filter((entry) => raw.test(entry))).toEqual([]);
    expect(logged.filter((line) => raw.test(line))).toEqual([]);
    expect(answers.filter((answer) => raw.test(answer))).toEqual([]);
    const hashed = (address: string) => createHash("sha256").update(`${SALT}\n${address}`).digest("hex");
    expect([...storage.map.keys()]).toEqual(expect.arrayContaining([`ip:${hashed(IP(10))}`, `ip:${hashed("2001:db8:1:2::/64")}`]));
    // Without the per-deploy salt the relay stores nothing and refuses.
    const unsalted = setup({ RELAY_IP_SALT: "" });
    expect((await unsalted.submit(IP(11))).body).toEqual({ error: "relay_unavailable" });
    expect([...unsalted.storage.map.keys()]).toEqual([]);
  });
});
