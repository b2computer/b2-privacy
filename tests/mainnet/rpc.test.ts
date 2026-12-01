// The mainnet build's RPC: the user's own URL, checked with getGenesisHash
// against mainnet's, stored locally only; any other network is refused. The
// connection lets that one origin through and still refuses every other.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { B2Error, MAINNET_GENESIS_HASH, checkGenesisHash, connect } from "b2-core";
import { Engine, messageFor, type AppError } from "../../apps/desktop/src/main/engine.js";
import { DEVNET_GENESIS, MAINNET_GENESIS, fakeRpc, type FakeServer } from "./fakes.js";

const servers: FakeServer[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const server of servers) await server.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function mainnetEngine(): Promise<{ engine: Engine; userData: string }> {
  const userData = await mkdtemp(join(tmpdir(), "b2-rpc-"));
  dirs.push(userData);
  const engine = new Engine(
    { userData, vaultProver: "/nonexistent", zkDir: "/nonexistent", poolProver: "/nonexistent", poolKeys: "/nonexistent", sponsorFile: undefined, indexerUrl: "http://127.0.0.1:9", defaultRpcUrl: "" },
    () => undefined,
    undefined,
    { network: "mainnet-beta", genesisHash: MAINNET_GENESIS, relayUrl: "http://127.0.0.1:9", snapshotUrl: "http://127.0.0.1:9", snapshotSha256: "0".repeat(64), vaultProgramId: null, vaultState: null },
  );
  return { engine, userData };
}

describe("the user's RPC (mainnet build)", () => {
  it("mainnet's genesis hash is the fixed value", () => {
    expect(MAINNET_GENESIS_HASH).toBe(MAINNET_GENESIS);
  });

  it("a wrong genesis hash is refused", async () => {
    const devnet = await fakeRpc(DEVNET_GENESIS);
    const mainnet = await fakeRpc(MAINNET_GENESIS);
    servers.push(devnet, mainnet);
    const refused = await checkGenesisHash(devnet.url, MAINNET_GENESIS_HASH).catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(B2Error);
    expect((refused as B2Error).code).toBe("WRONG_NETWORK");
    await expect(checkGenesisHash(mainnet.url, MAINNET_GENESIS_HASH)).resolves.toBe(MAINNET_GENESIS);
    expect(devnet.methods()).toEqual(["getGenesisHash"]);
  });

  it("Settings refuses an RPC of another network and stores nothing; mainnet's is stored locally", async () => {
    const devnet = await fakeRpc(DEVNET_GENESIS);
    const mainnet = await fakeRpc(MAINNET_GENESIS);
    servers.push(devnet, mainnet);
    const { engine, userData } = await mainnetEngine();
    expect((await engine.status()).rpcRequired, "first start asks for an RPC").toBe(true);

    const refused = (await engine.setRpc(devnet.url).catch((caught: unknown) => caught)) as AppError;
    expect(refused.code).toBe("WRONG_NETWORK");
    expect(refused.message).toBe(messageFor("WRONG_NETWORK"));
    await expect(readFile(join(userData, "settings.json"), "utf8")).rejects.toThrow();
    expect((await engine.status()).rpcRequired).toBe(true);

    const notAnUrl = (await engine.setRpc("mainnet please").catch((caught: unknown) => caught)) as AppError;
    expect(notAnUrl.code).toBe("RPC_URL_INVALID");

    await engine.setRpc(mainnet.url);
    expect(JSON.parse(await readFile(join(userData, "settings.json"), "utf8"))).toEqual({ rpcUrl: mainnet.url });
    expect((await engine.status()).rpcRequired).toBe(false);
    expect((await engine.settings()).rpcUrl).toBe(mainnet.url);
    expect(devnet.methods()).toEqual(["getGenesisHash"]);
  });

  it("the connection lets the user's RPC origin through and refuses every other host", async () => {
    const conn = await connect({
      endpoints: { solanaRpcUrl: "https://rpc.example.invalid/?key=x", indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" },
      allowOrigins: ["https://rpc.example.invalid"],
    });
    expect(conn.endpoints.solanaRpcUrl).toBe("https://rpc.example.invalid/?key=x");
    await expect(connect({ endpoints: { solanaRpcUrl: "https://other.example.invalid", indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" }, allowOrigins: ["https://rpc.example.invalid"] })).rejects.toMatchObject({ code: "NETWORK_EGRESS_BLOCKED" });
    await expect(connect({ endpoints: { solanaRpcUrl: "https://rpc.example.invalid", indexerUrl: "http://127.0.0.1:9", proverUrl: "http://127.0.0.1:9" } })).rejects.toMatchObject({ code: "NETWORK_EGRESS_BLOCKED" });
  });
});
