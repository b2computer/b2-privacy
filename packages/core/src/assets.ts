import { SOL_MINT } from "@heliuslabs/spr";
import { getAssociatedTokenAddress, getSplAssetVaultAddress } from "@heliuslabs/spr/addresses";
import { SHIELDED_POOL_PROGRAM_ID, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID } from "@heliuslabs/spr/interface";
import { AssetRegistry } from "@heliuslabs/spr/transaction";
import { address, getAddressDecoder, getBase58Decoder, type Address } from "@solana/kit";
import type { B2Connection } from "./connection.js";
import { B2Error } from "./errors.js";

/** What the wallet facade calls an asset: `"SOL"`, or an SPL mint address. */
export type AssetName = "SOL" | Address;

export const SOL: AssetName = "SOL";
export const SOL_ASSET_ID = 1n;
export const SOL_DECIMALS = 9;
/** The only token program the vault accepts. */
export const TOKEN_PROGRAM = address(SPL_TOKEN_PROGRAM_ID);
export const TOKEN_2022_PROGRAM = address(SPL_TOKEN_2022_PROGRAM_ID);

/** The pool's SPL asset registry record: discriminator 5, 7 reserved bytes, mint, asset id (u64 LE). */
const REGISTRY_SIZE = 48;
const REGISTRY_DISCRIMINATOR = 5;
/** SPL mint layout: decimals at byte 44. */
const MINT_DECIMALS_OFFSET = 44;

export interface AssetInfo {
  readonly name: AssetName;
  /** The pool's asset id: 1 for SOL, the registry's for a mint. */
  readonly assetId: bigint;
  /** The mint, or the pool's SOL mint (32 zero bytes). */
  readonly mint: Address;
  /** For display only; amounts are always base units. `null` until the mint account is read (`checkMint`). */
  readonly decimals: number | null;
  /** The mint's token program; `null` for SOL, and for a mint until `checkMint` reads it. */
  readonly tokenProgram: Address | null;
  /** The pool's SPL interface for the mint; `null` for SOL. */
  readonly splInterface: Address | null;
}

const SOL_INFO: AssetInfo = Object.freeze({
  name: SOL,
  assetId: SOL_ASSET_ID,
  mint: SOL_MINT,
  decimals: SOL_DECIMALS,
  tokenProgram: null,
  splInterface: null,
});

const addressDecoder = getAddressDecoder();
const base58 = getBase58Decoder();

/**
 * SOL and every mint in the pool's asset registry, read with one chain-wide
 * request: every registry record, filtered by nothing but the record's size
 * and discriminator. Loading it says nothing about which assets a wallet holds.
 */
export class AssetBook {
  readonly registry: AssetRegistry;
  /** The registry's asset ids in order: a change means outputs skipped before must be tried again. */
  readonly fingerprint: string;
  readonly #byId: ReadonlyMap<bigint, AssetInfo>;
  readonly #byMint: ReadonlyMap<string, AssetInfo>;

  private constructor(assets: readonly AssetInfo[]) {
    this.registry = new AssetRegistry(assets.filter((asset) => asset.assetId !== SOL_ASSET_ID).map((asset) => [asset.assetId, asset.mint] as const));
    this.fingerprint = assets.map((asset) => `${asset.assetId}:${asset.mint}`).sort().join(",");
    this.#byId = new Map(assets.map((asset) => [asset.assetId, asset]));
    this.#byMint = new Map(assets.map((asset) => [asset.mint, asset]));
  }

  static async load(conn: B2Connection): Promise<AssetBook> {
    const records = await conn.client.solanaRpc
      .getProgramAccounts(SHIELDED_POOL_PROGRAM_ID, {
        encoding: "base64",
        filters: [{ dataSize: BigInt(REGISTRY_SIZE) }, { memcmp: { offset: 0n, bytes: base58.decode(Uint8Array.of(REGISTRY_DISCRIMINATOR)) as never, encoding: "base58" } }],
      })
      .send();
    const assets: AssetInfo[] = [SOL_INFO];
    for (const { account } of records) {
      const data = Buffer.from(account.data[0], "base64");
      const mint = addressDecoder.decode(data.subarray(8, 40));
      assets.push(
        Object.freeze({
          name: mint,
          assetId: data.readBigUInt64LE(40),
          mint,
          decimals: null,
          tokenProgram: null,
          splInterface: await getSplAssetVaultAddress(mint),
        }),
      );
    }
    return new AssetBook(assets);
  }

  byId(assetId: bigint): AssetInfo | undefined {
    return this.#byId.get(assetId);
  }

  byMint(mint: Address): AssetInfo | undefined {
    return this.#byMint.get(mint);
  }

  /** `"SOL"` or a mint the pool accepts; anything else throws. */
  get(name: AssetName): AssetInfo {
    const info = name === SOL ? SOL_INFO : this.#byMint.get(name);
    if (!info) throw new B2Error("ASSET_UNSUPPORTED", "request", "the privacy pool has no SPL interface for this mint", { details: { asset: name } });
    return info;
  }

  all(): readonly AssetInfo[] {
    return [...this.#byId.values()];
  }
}

/**
 * Refuses, before anything is built, a mint the vault cannot hold: one owned
 * by Token-2022 (`TOKEN_PROGRAM_UNSUPPORTED`), by no token program, or
 * without an SPL interface in the pool. Reads the mint account, so only a
 * shield or an unshield calls it: both publish the mint anyway.
 */
export async function checkMint(conn: B2Connection, book: AssetBook, name: AssetName): Promise<AssetInfo> {
  if (name === SOL) return SOL_INFO;
  const mint = name as Address;
  const account = (await conn.client.solanaRpc.getAccountInfo(mint, { encoding: "base64" }).send()).value;
  if (account?.owner === TOKEN_2022_PROGRAM) {
    throw new B2Error("TOKEN_PROGRAM_UNSUPPORTED", "request", "Token-2022 mints are not supported; only the classic SPL Token program", { details: { mint } });
  }
  if (account?.owner !== TOKEN_PROGRAM) {
    throw new B2Error("ASSET_UNSUPPORTED", "request", "not a mint of the classic SPL Token program", { details: { mint } });
  }
  const data = Buffer.from(account.data[0], "base64");
  return Object.freeze({ ...book.get(mint), tokenProgram: account.owner, decimals: data[MINT_DECIMALS_OFFSET] ?? 0 });
}

/** The public account an asset settles with: the owner itself for SOL, its associated token account for a mint. */
export async function settlementAccount(owner: Address, asset: AssetInfo): Promise<Address> {
  if (asset.splInterface === null) return owner;
  if (asset.tokenProgram === null) throw new B2Error("ASSET_UNSUPPORTED", "request", "the mint's token program was not checked", { details: { mint: asset.mint } });
  return getAssociatedTokenAddress(owner, asset.mint, asset.tokenProgram);
}

export function assetName(info: Pick<AssetInfo, "assetId" | "mint">): AssetName {
  return info.assetId === SOL_ASSET_ID ? SOL : info.mint;
}
