// Localnet-only test keys, derived from public text so every script and test
// derives the same ones. Never used outside a local validator.
//
//   node --import ./scripts/resolve-ts.mjs scripts/localnet-keys.ts upgrade-authority   prints its address

import { createKeyPairSignerFromPrivateKeyBytes, type KeyPairSigner } from "@solana/kit";
import { B2Keys } from "b2-core";

/** `text`, right-aligned in 32 bytes. */
function padded(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}

/** The localnet treasury wallet's phrase (a BIP39 test vector), so a restore of it finds the B2 fees as on mainnet. */
export const LOCALNET_TREASURY_MNEMONIC = "letter advice cage absurd amount doctor acoustic avoid letter advice cage above";

/** The claim secret of the localnet treasury (the B2 fee outputs): the treasury wallet's reusable-address secret. */
export const LOCALNET_TREASURY_SECRET = await (async () => {
  const keys = await B2Keys.fromMnemonic(LOCALNET_TREASURY_MNEMONIC);
  try {
    return keys.addressSecret();
  } finally {
    keys.destroy();
  }
})();

/** The localnet vault program's upgrade authority: scripts/localnet.sh loads the program with it, and only it can set the config. */
export function localnetUpgradeAuthority(): Promise<KeyPairSigner> {
  return createKeyPairSignerFromPrivateKeyBytes(padded("b2 localnet upgrade authority"));
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv[2] === "upgrade-authority") {
  process.stdout.write(`${(await localnetUpgradeAuthority()).address}\n`);
}
