// T5: the relay's stopgap refusals (429 rate_limited, 503 relay_unavailable)
// in the web app: the busy message, at most one automatic retry, and nothing
// sent or kept pending, against a fake relay and a fake RPC.

import { afterAll, describe, expect, it } from "vitest";
import { AccountRole, address, createNoopSigner, generateKeyPairSigner, type Instruction, type TransactionSigner } from "@solana/kit";
import { B2Error, RelayClient, connect, sendVaultInstruction } from "b2-core";
import { fakeRelay, fakeRpc, type FakeServer } from "../../../../tests/mainnet/fakes.js";
import { BusyRelay, RELAY_BUSY_MESSAGE } from "../../src/relay-busy.js";

const VAULT_PROGRAM = address("E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");
const servers: FakeServer[] = [];
afterAll(async () => {
  for (const server of servers) await server.close();
});

function vaultLike(sponsor: TransactionSigner): Instruction {
  return { programAddress: VAULT_PROGRAM, accounts: [{ address: sponsor.address, role: AccountRole.WRITABLE_SIGNER, signer: sponsor } as never], data: new Uint8Array([2, 1, 2, 3]) };
}

async function setup(fail: string, failTimes?: number) {
  const rpc = await fakeRpc();
  const relayKey = await generateKeyPairSigner();
  const relayServer = await fakeRelay(relayKey, { fail, ...(failTimes === undefined ? {} : { failTimes }) });
  servers.push(rpc, relayServer);
  const conn = await connect({ endpoints: { solanaRpcUrl: rpc.url, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" } });
  const waits: number[] = [];
  const relay = new BusyRelay(new RelayClient(relayServer.url), { sleep: async (ms) => void waits.push(ms) });
  const sponsor = createNoopSigner((await relay.info()).feePayer);
  const submits = () => relayServer.requests.filter((request) => request.method === "POST" && request.path === "/v1/submit").length;
  return { rpc, conn, relay, sponsor, waits, submits };
}

describe("T5 · the relay is busy (429 or 503)", () => {
  for (const [fail, status] of [["rate_limited", 429], ["relay_unavailable", 503]] as const) {
    it(`${status} ${fail}: the busy message after one automatic retry; nothing sent, nothing pending`, async () => {
      const { rpc, conn, relay, sponsor, waits, submits } = await setup(fail);
      const error = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], relay).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as { code?: string }).code).toBe("RELAY_BUSY");
      expect((error as Error).message).toBe(RELAY_BUSY_MESSAGE);
      expect(RELAY_BUSY_MESSAGE).toBe("The relay is busy right now. Please try again in a few minutes.");
      expect(submits(), "one submission and one automatic retry").toBe(2);
      expect(waits).toHaveLength(1);
      // Refused before anything reached the chain, and not an unknown outcome (CONFIRM_UNKNOWN), the only
      // error after which the wallet records a pending spend: its state is unchanged (test:web checks it in the page).
      expect(rpc.methods()).not.toContain("sendTransaction");
    });
  }

  it("a refusal and then an acceptance: the automatic retry sends it, once", async () => {
    const { conn, relay, sponsor, waits, submits } = await setup("relay_unavailable", 1);
    const sent = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], relay);
    expect(sent.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
    expect(submits()).toBe(2);
    expect(waits).toHaveLength(1);
  });

  it("any other refusal is not retried and keeps its own code", async () => {
    const { conn, relay, sponsor, waits, submits } = await setup("NOT_ALLOWED");
    const error = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], relay).catch((caught: unknown) => caught);
    expect((error as B2Error).code).toBe("RELAY_NOT_ALLOWED");
    expect(submits()).toBe(1);
    expect(waits).toEqual([]);
  });
});
