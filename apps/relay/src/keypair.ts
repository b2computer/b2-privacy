import { createKeyPairFromBytes, getAddressFromPublicKey, getBase58Encoder } from "@solana/kit";

export interface FeePayer {
  readonly privateKey: CryptoKey;
  readonly address: string;
}

let cached: { readonly secret: string; readonly feePayer: Promise<FeePayer | undefined> } | undefined;

function secretBytes(secret: string): Uint8Array | undefined {
  const text = secret.trim();
  if (text.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return undefined;
    }
    if (!Array.isArray(parsed) || !parsed.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return undefined;
    return Uint8Array.from(parsed as number[]);
  }
  try {
    return new Uint8Array(getBase58Encoder().encode(text));
  } catch {
    return undefined;
  }
}

async function load(secret: string): Promise<FeePayer | undefined> {
  const bytes = secretBytes(secret);
  if (bytes?.length !== 64) return undefined;
  try {
    // Checks that the public half belongs to the private half.
    const pair = await createKeyPairFromBytes(bytes, false);
    return { privateKey: pair.privateKey, address: await getAddressFromPublicKey(pair.publicKey) };
  } catch {
    return undefined;
  } finally {
    bytes.fill(0);
  }
}

/**
 * The fee payer from `RELAY_KEYPAIR`: 64 bytes (secret key, then public key)
 * as a JSON array, the Solana CLI's keypair file, or as base58. Undefined when
 * it is missing or malformed.
 */
export function feePayerFrom(secret: string | undefined): Promise<FeePayer | undefined> {
  if (!secret) return Promise.resolve(undefined);
  if (cached?.secret !== secret) cached = { secret, feePayer: load(secret) };
  return cached.feePayer;
}
