// The mainnet build's fee relay, against a fake relay and a fake RPC: the
// posted transaction has the relay as fee payer and no signatures, every
// relay error code reaches the app's error box as a short message, a relay
// signature over anything else is refused, and Unshield's self-rescue sends
// without the relay.

import { afterAll, describe, expect, it } from "vitest";
import {
  AccountRole,
  address,
  createNoopSigner,
  generateKeyPairSigner,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { B2Error, RELAY_ERROR_CODES, RelayClient, connect, sendVaultInstruction, type B2Connection } from "b2-core";
import { messageFor, sponsorRoute, toAppError } from "../../apps/desktop/src/main/engine.js";
import { fakeRelay, fakeRpc, type FakeServer } from "./fakes.js";

const VAULT_PROGRAM = address("E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6");
const servers: FakeServer[] = [];
afterAll(async () => {
  for (const server of servers) await server.close();
});

/** Shaped like a vault transfer or unshield: the sponsor is the only signer, writable. */
function vaultLike(sponsor: TransactionSigner): Instruction {
  return {
    programAddress: VAULT_PROGRAM,
    accounts: [{ address: sponsor.address, role: AccountRole.WRITABLE_SIGNER, signer: sponsor } as never],
    data: new Uint8Array([2, 1, 2, 3]),
  };
}

async function setup(options: { fail?: string; signOther?: boolean } = {}) {
  const rpc = await fakeRpc();
  const relayKey = await generateKeyPairSigner();
  const relayServer = await fakeRelay(relayKey, options);
  servers.push(rpc, relayServer);
  const conn: B2Connection = await connect({ endpoints: { solanaRpcUrl: rpc.url, indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" } });
  return { rpc, relayKey, relayServer, conn, relay: new RelayClient(relayServer.url) };
}

describe("fee relay (mainnet build)", () => {
  it("reads the fee payer from /v1/info and posts the transaction unsigned, the relay as fee payer", async () => {
    const { rpc, relayKey, relayServer, conn, relay } = await setup();
    const info = await relay.info();
    expect(info).toEqual({ feePayer: relayKey.address, maxCostLamports: 50_000n });
    const sponsor = createNoopSigner(info.feePayer);
    const sent = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], relay);

    const posts = relayServer.requests.filter((request) => request.method === "POST");
    expect(posts.map((request) => request.path)).toEqual(["/v1/submit"]);
    const body = JSON.parse(posts[0]!.body) as Record<string, string>;
    expect(Object.keys(body)).toEqual(["transaction"]);
    const posted = getTransactionDecoder().decode(getBase64Encoder().encode(body["transaction"]!));
    const message = getCompiledTransactionMessageDecoder().decode(posted.messageBytes);
    expect(message.staticAccounts[0], "fee payer").toBe(relayKey.address);
    expect(Object.keys(posted.signatures)).toEqual([relayKey.address]);
    expect(Object.values(posted.signatures), "no signatures").toEqual([null]);
    expect(rpc.methods(), "the app sends nothing itself").not.toContain("sendTransaction");
    expect(rpc.methods()).toContain("getSignatureStatuses");
    expect(sent.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  });

  it("each relay error code is a typed error and a short message in the error box", async () => {
    expect([...RELAY_ERROR_CODES]).toEqual(["BAD_TX", "NOT_ALLOWED", "TOO_EXPENSIVE", "RATE_LIMITED", "BUDGET_EXHAUSTED", "SEND_FAILED"]);
    const messages = new Set<string>();
    for (const code of RELAY_ERROR_CODES) {
      const { rpc, conn, relay } = await setup({ fail: code });
      const sponsor = createNoopSigner((await relay.info()).feePayer);
      const error = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], relay).catch((caught: unknown) => caught);
      expect(error, code).toBeInstanceOf(B2Error);
      expect((error as B2Error).code, code).toBe(`RELAY_${code}`);
      expect((error as B2Error).details?.["included"], code).toBe(false);
      expect(rpc.methods(), code).not.toContain("sendTransaction");
      const shown = toAppError(error);
      expect(shown.code, code).toBe(`RELAY_${code}`);
      expect(shown.message, code).not.toBe(messageFor("UNKNOWN"));
      expect(shown.message.length, code).toBeLessThanOrEqual(90);
      messages.add(shown.message);
    }
    expect(messages.size, "one message per code").toBe(RELAY_ERROR_CODES.length);
  });

  it("the stopgap limits' 429 rate_limited and 503 relay_unavailable are RELAY_RATE_LIMITED and RELAY_BUDGET_EXHAUSTED, not included", async () => {
    for (const [fail, code, status] of [["rate_limited", "RELAY_RATE_LIMITED", 429], ["relay_unavailable", "RELAY_BUDGET_EXHAUSTED", 503]] as const) {
      const { rpc, conn, relay } = await setup({ fail });
      const sponsor = createNoopSigner((await relay.info()).feePayer);
      const error = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], relay).catch((caught: unknown) => caught);
      expect((error as B2Error).code, fail).toBe(code);
      expect((error as B2Error).details, fail).toEqual({ included: false, status });
      expect(rpc.methods(), fail).not.toContain("sendTransaction");
    }
  });

  it("a relay that cannot be reached or answers out of contract is RELAY_UNAVAILABLE", async () => {
    const { conn } = await setup();
    const gone = new RelayClient("http://127.0.0.1:9");
    const sponsor = createNoopSigner((await generateKeyPairSigner()).address);
    const error = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], gone).catch((caught: unknown) => caught);
    expect((error as B2Error).code).toBe("RELAY_UNAVAILABLE");
    expect(toAppError(error).message).not.toBe(messageFor("UNKNOWN"));
  });

  it("a relay signature over anything but the posted message is refused", async () => {
    const { conn, relay } = await setup({ signOther: true });
    const sponsor = createNoopSigner((await relay.info()).feePayer);
    const error = await sendVaultInstruction(conn, sponsor, vaultLike(sponsor), [], relay).catch((caught: unknown) => caught);
    expect((error as B2Error).code).toBe("RELAY_BAD_SIGNATURE");
  });

  it("self-rescue: Unshield paid from the public account sends through the RPC, not the relay", async () => {
    const { rpc, relayServer, conn } = await setup();
    const own = await generateKeyPairSigner();
    const sent = await sendVaultInstruction(conn, own, vaultLike(own));
    expect(rpc.methods()).toContain("sendTransaction");
    expect(relayServer.requests, "no request to the relay").toEqual([]);
    expect(sent.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);

    expect(sponsorRoute("mainnet-beta", "shield", false)).toBe("public");
    expect(sponsorRoute("mainnet-beta", "send", false)).toBe("relay");
    expect(sponsorRoute("mainnet-beta", "unshield", false)).toBe("relay");
    expect(sponsorRoute("mainnet-beta", "unshield", true)).toBe("public");
    for (const operation of ["shield", "send", "unshield"] as const) expect(sponsorRoute("localnet", operation, false)).toBe("sponsor");
  });
});
