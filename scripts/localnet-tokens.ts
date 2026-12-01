// Test assets on the running localnet: mint A (6 decimals) and mint B
// (9 decimals) under the classic SPL Token program, their SPL interfaces in
// the privacy pool, a Token-2022 mint (no interface, for refusals), and test
// balances for a holder. The mint authority and every other key are
// generated per run and kept in .localnet/tokens/, which is never committed.
// Loopback RPC only. `node scripts/localnet-tokens.ts` creates them;
// importing this file only reads them.

import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getCreateAssociatedTokenAccountInstructionAsync, getCreateSplInterfaceInstructionAsync } from "@heliuslabs/spr/instructions";
import { getAssociatedTokenAddress, getSplAssetRegistryAddress, getSplAssetVaultAddress } from "@heliuslabs/spr/addresses";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createTransactionMessage,
  getAddressEncoder,
  getSignatureFromTransaction,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";

export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const MINT_SIZE = 82;
const HOLDER_BALANCE = 1_000_000_000_000n;

const ROOT = new URL("..", import.meta.url).pathname;
export const TOKENS_DIR = join(ROOT, ".localnet", "tokens");
const MANIFEST = join(TOKENS_DIR, "tokens.json");

export interface TestMint {
  readonly address: Address;
  readonly decimals: number;
  readonly tokenProgram: Address;
  readonly splInterface: Address | null;
}

export interface TestTokens {
  readonly mintA: TestMint;
  readonly mintB: TestMint;
  readonly token2022: TestMint;
  readonly holder: Address;
}

function rpcUrl(): string {
  const url = process.env["ZOLANA_ENDPOINT"] ?? "http://127.0.0.1:8899";
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) throw new Error(`refusing a non-loopback RPC: ${url}`);
  return url;
}

async function newKey(name: string): Promise<KeyPairSigner> {
  const seed = randomBytes(32);
  await writeFile(join(TOKENS_DIR, `${name}.key`), `${JSON.stringify([...seed])}\n`, { mode: 0o600 });
  return createKeyPairSignerFromPrivateKeyBytes(seed);
}

/** A key this script generated for the current run. */
export async function loadKey(name: string): Promise<KeyPairSigner> {
  const seed = Uint8Array.from(JSON.parse(await readFile(join(TOKENS_DIR, `${name}.key`), "utf8")) as number[]);
  return createKeyPairSignerFromPrivateKeyBytes(seed);
}

export async function loadTokens(): Promise<TestTokens> {
  return JSON.parse(await readFile(MANIFEST, "utf8")) as TestTokens;
}

const u64 = (value: bigint) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
};

function createAccountInstruction(payer: KeyPairSigner, account: KeyPairSigner, lamports: bigint, space: number, owner: Address): Instruction {
  const data = new Uint8Array(4 + 8 + 8 + 32);
  data.set(u64(lamports), 4);
  data.set(u64(BigInt(space)), 12);
  data.set(getAddressEncoder().encode(owner), 20);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: account.address, role: AccountRole.WRITABLE_SIGNER, signer: account },
    ],
    data,
  } as unknown as Instruction;
}

/** InitializeMint2: decimals, mint authority, no freeze authority. */
function initializeMintInstruction(mint: Address, decimals: number, authority: Address, tokenProgram: Address): Instruction {
  const data = new Uint8Array(1 + 1 + 32 + 1);
  data[0] = 20;
  data[1] = decimals;
  data.set(getAddressEncoder().encode(authority), 2);
  return { programAddress: tokenProgram, accounts: [{ address: mint, role: AccountRole.WRITABLE }], data };
}

function mintToInstruction(mint: Address, destination: Address, authority: KeyPairSigner, amount: bigint, tokenProgram: Address): Instruction {
  return {
    programAddress: tokenProgram,
    accounts: [
      { address: mint, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
      { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority },
    ],
    data: Uint8Array.from([7, ...u64(amount)]),
  } as Instruction;
}

async function send(payer: KeyPairSigner, instructions: readonly Instruction[]): Promise<Signature> {
  const rpc = createSolanaRpc(rpcUrl());
  const { value: lifetime } = await rpc.getLatestBlockhash().send();
  const signed = await signTransactionMessageWithSigners(
    pipe(
      createTransactionMessage({ version: 0 }),
      (draft) => setTransactionMessageFeePayerSigner(payer, draft),
      (draft) => setTransactionMessageLifetimeUsingBlockhash(lifetime, draft),
      (draft) => appendTransactionMessageInstructions(instructions, draft),
    ),
  );
  assertIsTransactionWithBlockhashLifetime(signed);
  const signature = getSignatureFromTransaction(signed);
  await sendTransactionWithoutConfirmingFactory({ rpc })(signed, { commitment: "confirmed" });
  for (let attempt = 0; attempt < 120; attempt++) {
    const status = (await rpc.getSignatureStatuses([signature]).send()).value[0];
    if (status?.err) throw new Error(`transaction ${signature} failed: ${JSON.stringify(status.err)}`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`transaction ${signature} did not confirm`);
}

async function airdrop(to: Address, lamports: bigint): Promise<void> {
  const rpc = createSolanaRpc(rpcUrl());
  const signature = await rpc.requestAirdrop(to, lamports as never).send();
  for (let attempt = 0; attempt < 120; attempt++) {
    const status = (await rpc.getSignatureStatuses([signature]).send()).value[0];
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("airdrop did not confirm");
}

async function createMint(payer: KeyPairSigner, authority: Address, name: string, decimals: number, tokenProgram: Address): Promise<Address> {
  const mint = await newKey(name);
  const rpc = createSolanaRpc(rpcUrl());
  const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(MINT_SIZE)).send();
  await send(payer, [createAccountInstruction(payer, mint, rent, MINT_SIZE, tokenProgram), initializeMintInstruction(mint.address, decimals, authority, tokenProgram)]);
  return mint.address;
}

/** Mints `amount` base units of a test mint to `owner`'s associated token account, creating it if needed. */
export async function mintTestTokens(mint: TestMint, owner: Address, amount: bigint): Promise<Address> {
  const authority = await loadKey("authority");
  const ata = await getAssociatedTokenAddress(owner, mint.address, mint.tokenProgram);
  await send(authority, [
    await getCreateAssociatedTokenAccountInstructionAsync({ payer: authority, owner, mint: mint.address, tokenProgram: mint.tokenProgram }),
    mintToInstruction(mint.address, ata, authority, amount, mint.tokenProgram),
  ]);
  return ata;
}

async function main(): Promise<void> {
  await mkdir(TOKENS_DIR, { recursive: true });
  const authority = await newKey("authority");
  const holder = await newKey("holder");
  await airdrop(authority.address, 100_000_000_000n);
  const mints: Record<"mintA" | "mintB" | "token2022", TestMint> = {} as never;
  for (const [name, decimals, tokenProgram] of [
    ["mintA", 6, TOKEN_PROGRAM],
    ["mintB", 9, TOKEN_PROGRAM],
    ["token2022", 9, TOKEN_2022_PROGRAM],
  ] as const) {
    const mint = await createMint(authority, authority.address, name, decimals, tokenProgram);
    let splInterface: Address | null = null;
    if (tokenProgram === TOKEN_PROGRAM) {
      // The pinned localnet's protocol config allows anyone to create an SPL interface.
      await send(authority, [await getCreateSplInterfaceInstructionAsync({ authority, mint, tokenProgram })]);
      splInterface = await getSplAssetVaultAddress(mint);
      const registry = await createSolanaRpc(rpcUrl()).getAccountInfo(await getSplAssetRegistryAddress(mint), { encoding: "base64" }).send();
      if (!registry.value) throw new Error(`no asset registry record for ${name}`);
    }
    mints[name] = { address: mint, decimals, tokenProgram, splInterface };
  }
  const tokens: TestTokens = { ...mints, holder: holder.address };
  await writeFile(MANIFEST, `${JSON.stringify(tokens, null, 2)}\n`);
  for (const mint of [tokens.mintA, tokens.mintB]) await mintTestTokens(mint, holder.address, HOLDER_BALANCE);
  console.log(`[localnet] test mints A ${tokens.mintA.address} (6 decimals), B ${tokens.mintB.address} (9 decimals), Token-2022 ${tokens.token2022.address}; SPL interfaces created`);
}

if (import.meta.main) await main();
