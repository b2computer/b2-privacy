// Read-only facts about the privacy pool program on Solana mainnet. Uses no
// keys, signs nothing, sends no transaction, and does not use b2-core (which
// only talks to loopback). Every refusal or rate limit is recorded, not fatal.
//
//   node scripts/mainnet-facts.ts [output.json]

import { writeFile } from "node:fs/promises";
import { getProtocolConfigAddress, getSplAssetCounterAddress, getSplAssetRegistryAddress, getSplAssetVaultAddress, getTreeAddress } from "@heliuslabs/spr/addresses";
import { decodeProtocolConfig, decodeSplAssetCounter, decodeSplAssetRegistry } from "@heliuslabs/spr/interface";
import { address, createSolanaRpc, getAddressDecoder, type Signature } from "@solana/kit";

const ENDPOINT = "https://api.mainnet-beta.solana.com";
const PROGRAM = address("ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW");
const USDC = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const SIGNATURE_WINDOW = 1000;
const SAMPLE_SIZE = 20;
const PAUSE_MS = 400;

interface Failure {
  readonly step: string;
  readonly error: string;
}

const failures: Failure[] = [];
const rpc = createSolanaRpc(ENDPOINT);
const addressDecoder = getAddressDecoder();
const pause = () => new Promise((resolve) => setTimeout(resolve, PAUSE_MS));

async function attempt<T>(step: string, run: () => Promise<T>): Promise<T | undefined> {
  for (let tries = 0; tries < 3; tries++) {
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const limited = /429|rate|too many/i.test(message);
      if (!limited || tries === 2) {
        failures.push({ step, error: message.slice(0, 300) });
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000 * (tries + 1)));
    }
  }
  return undefined;
}

const queriedAt = new Date().toISOString();
const account = await attempt("getAccountInfo", () => rpc.getAccountInfo(PROGRAM, { encoding: "base64" }).send());
const program =
  account === undefined
    ? { known: false }
    : {
        known: true,
        exists: account.value !== null,
        executable: account.value?.executable ?? false,
        owner: account.value?.owner ?? null,
        dataLength: account.value ? Buffer.from(account.value.data[0], "base64").length : null,
        slot: Number(account.context.slot),
      };

await pause();
const page = await attempt("getSignaturesForAddress", () => rpc.getSignaturesForAddress(PROGRAM, { limit: SIGNATURE_WINDOW }).send());
const entries = page ?? [];
const times = entries.map((entry) => entry.blockTime).filter((time): time is NonNullable<typeof time> => time !== null).map(Number);
const spanSeconds = times.length > 1 ? Math.max(...times) - Math.min(...times) : null;
const activity = {
  signatures: entries.length,
  failed: entries.filter((entry) => entry.err !== null).length,
  newest: times.length ? new Date(Math.max(...times) * 1000).toISOString() : null,
  oldest: times.length ? new Date(Math.min(...times) * 1000).toISOString() : null,
  spanHours: spanSeconds === null ? null : Math.round((spanSeconds / 3600) * 100) / 100,
  transactionsPerHour: spanSeconds ? Math.round((entries.length / (spanSeconds / 3600)) * 100) / 100 : null,
};

const sampled: Signature[] = [];
if (entries.length > 0) {
  const step = Math.max(1, Math.floor(entries.length / SAMPLE_SIZE));
  for (let index = 0; index < entries.length && sampled.length < SAMPLE_SIZE; index += step) sampled.push(entries[index]!.signature);
}
const samples = [];
for (const signature of sampled) {
  await pause();
  const tx = await attempt(`getTransaction ${signature.slice(0, 8)}`, () =>
    rpc.getTransaction(signature, { encoding: "base64", maxSupportedTransactionVersion: 1, commitment: "confirmed" }).send(),
  );
  if (!tx) continue;
  const raw = Buffer.from((tx.transaction as readonly [string, string])[0], "base64");
  const signerCount = raw[0] === 0x81 ? (raw[1] ?? 0) : (raw[0] ?? 0);
  const pre = tx.meta?.preBalances[0];
  const post = tx.meta?.postBalances[0];
  samples.push({
    signature,
    slot: Number(tx.slot),
    blockTime: tx.blockTime === null ? null : new Date(Number(tx.blockTime) * 1000).toISOString(),
    version: tx.version ?? "legacy",
    sizeBytes: raw.length,
    fee: tx.meta ? Number(tx.meta.fee) : null,
    signers: signerCount,
    feePayerLamportChange: pre === undefined || post === undefined ? null : Number(post) - Number(pre),
    failed: tx.meta?.err !== null,
  });
}

await pause();
const protocolConfigAddress = await getProtocolConfigAddress();
const protocolAccount = await attempt("protocolConfig", () => rpc.getAccountInfo(protocolConfigAddress, { encoding: "base64" }).send());
let protocolConfig: ReturnType<typeof decodeProtocolConfig> | null = null;
if (protocolAccount?.value) {
  try {
    protocolConfig = decodeProtocolConfig(Buffer.from(protocolAccount.value.data[0], "base64"));
  } catch (error) {
    failures.push({ step: "decodeProtocolConfig", error: error instanceof Error ? error.message : String(error) });
  }
}

await pause();
const assetCounterAddress = await getSplAssetCounterAddress();
const counterAccount = await attempt("splAssetCounter", () => rpc.getAccountInfo(assetCounterAddress, { encoding: "base64" }).send());
let assetCounter: ReturnType<typeof decodeSplAssetCounter> | null = null;
if (counterAccount?.value) {
  try {
    assetCounter = decodeSplAssetCounter(Buffer.from(counterAccount.value.data[0], "base64"));
  } catch (error) {
    failures.push({ step: "decodeSplAssetCounter", error: error instanceof Error ? error.message : String(error) });
  }
}

await pause();
const usdcRegistryAddress = await getSplAssetRegistryAddress(USDC);
const usdcRegistryAccount = await attempt("usdcRegistry", () => rpc.getAccountInfo(usdcRegistryAddress, { encoding: "base64" }).send());
let usdcRegistry: ReturnType<typeof decodeSplAssetRegistry> | null = null;
if (usdcRegistryAccount?.value) {
  try {
    usdcRegistry = decodeSplAssetRegistry(Buffer.from(usdcRegistryAccount.value.data[0], "base64"));
  } catch (error) {
    failures.push({ step: "decodeUsdcRegistry", error: error instanceof Error ? error.message : String(error) });
  }
}

await pause();
const usdcInterface = await getSplAssetVaultAddress(USDC);
const usdcInterfaceAccount = await attempt("usdcInterface", () => rpc.getAccountInfo(usdcInterface, { encoding: "base64" }).send());
let usdcInterfaceTokenBalance: unknown = null;
if (usdcInterfaceAccount?.value) {
  await pause();
  usdcInterfaceTokenBalance = await attempt("usdcInterfaceTokenBalance", () => rpc.getTokenAccountBalance(usdcInterface).send().then((result) => result.value));
}

await pause();
const upgradeAuthority = await attempt("upgradeAuthority", async () => {
  const info = await rpc.getAccountInfo(PROGRAM, { encoding: "base64" }).send();
  if (!info.value) return { exists: false as const };
  const data = Buffer.from(info.value.data[0], "base64");
  if (data.length < 36) return { exists: true as const, dataLength: data.length };
  const programData = addressDecoder.decode(data.subarray(4, 36));
  await pause();
  const programDataAccount = await rpc.getAccountInfo(programData, { encoding: "base64" }).send();
  if (!programDataAccount.value) return { programData, missing: true as const };
  const programDataBytes = Buffer.from(programDataAccount.value.data[0], "base64");
  const lastDeploySlot = Number(programDataBytes.readBigUInt64LE(4));
  const hasAuthority = programDataBytes[12] === 1;
  return {
    programData,
    lastDeploySlot,
    upgradeAuthority: hasAuthority ? addressDecoder.decode(programDataBytes.subarray(13, 45)) : null,
  };
});

// Every tree account (ids below the protocol config's next tree id), read
// with spr-tree's repr(C) layout: a 72-byte header, the state tree (next
// index, root, root-history cursor, length, capacity, then the subtrees and
// 500 roots), then the nullifier tree (sequence number, next index, height,
// batch index, capacity, batch sizes, pending batch, queue next index, close
// watermark, root-history cursor).
const trees: unknown[] = [];
for (let id = 0; id < Number(protocolConfig?.nextTreeId ?? 0); id++) {
  await pause();
  const tree = await getTreeAddress(id);
  const info = await attempt(`tree ${id}`, () => rpc.getAccountInfo(tree, { encoding: "base64" }).send());
  if (!info?.value) {
    trees.push({ id, tree, exists: false });
    continue;
  }
  const data = Buffer.from(info.value.data[0], "base64");
  const utxo = 72;
  const nullifier = utxo + 17080;
  const u64 = (offset: number) => data.readBigUInt64LE(offset);
  const nextIndex = u64(nullifier + 8);
  const queueNext = u64(nullifier + 56);
  trees.push({
    id,
    tree,
    slot: Number(info.context.slot),
    dataLength: data.length,
    stateTree: {
      leafCount: u64(utxo).toString(),
      rootHistoryCursor: data.readUInt16LE(utxo + 40),
      rootHistoryLength: data.readUInt16LE(utxo + 42),
      rootHistoryCapacity: data.readUInt16LE(utxo + 44),
      lastUpdateSlot: u64(utxo + 48).toString(),
    },
    nullifierTree: {
      sequenceNumber: u64(nullifier).toString(),
      nextIndex: nextIndex.toString(),
      height: data.readUInt32LE(nullifier + 16),
      batchSize: u64(nullifier + 32).toString(),
      zkpBatchSize: u64(nullifier + 40).toString(),
      queueNextIndex: queueNext.toString(),
      queuedNullifiers: (queueNext - nextIndex).toString(),
      rootHistoryCursor: u64(nullifier + 72).toString(),
    },
  });
}

const facts = {
  endpoint: ENDPOINT,
  program: PROGRAM,
  queriedAt,
  readOnly: "getAccountInfo, getSignaturesForAddress, getTransaction and getTokenAccountBalance only; no keys, no transaction sent",
  programAccount: program,
  lastSignatures: activity,
  samples,
  protocolConfigAddress,
  protocolConfig: protocolConfig
    ? {
        authority: protocolConfig.authority,
        treeCreationAuthority: protocolConfig.treeCreationAuthority,
        treeCreationIsPermissionless: protocolConfig.treeCreationIsPermissionless,
        foresterAuthority: protocolConfig.foresterAuthority,
        ringCreationAuthority: protocolConfig.ringCreationAuthority,
        ringActivationIsPermissionless: protocolConfig.ringActivationIsPermissionless,
        splInterfaceCreationIsPermissionless: protocolConfig.splInterfaceCreationIsPermissionless,
        feeAuthority: protocolConfig.feeAuthority,
        nextTreeId: protocolConfig.nextTreeId,
      }
    : null,
  assetCounterAddress,
  assetCounter: assetCounter ? { nextId: assetCounter.nextId.toString() } : null,
  usdc: {
    mint: USDC,
    registryAddress: usdcRegistryAddress,
    registry: usdcRegistry ? { mint: usdcRegistry.mint, assetId: usdcRegistry.assetId.toString() } : null,
    interface: usdcInterface,
    interfaceExists: usdcInterfaceAccount?.value != null,
    interfaceTokenBalance: usdcInterfaceTokenBalance,
  },
  upgradeAuthority,
  trees,
  failures,
};
const output = process.argv[2];
if (output) await writeFile(output, `${JSON.stringify(facts, null, 2)}\n`);
else process.stdout.write(`${JSON.stringify(facts, null, 2)}\n`);
