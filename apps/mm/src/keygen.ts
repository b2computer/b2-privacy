// Makes a market maker's keys on the machine it runs on:
//
//   node … apps/mm/src/keygen.ts <entry|exit> <dir>
//
// Writes <dir>/mnemonic and <dir>/fee-payer.json; for an entry market maker
// also <dir>/wallet.json (the public wallet its inventory is shielded from and
// swept J balances go to), for an exit one <dir>/hot-wallets.json (three).
// Files are mode 600 and never overwritten. The public addresses go to
// stdout and <dir>/addresses.

import { generateKeyPairSync } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { generateMnemonic } from "b2-core";

const fail = (message: string): never => {
  process.stderr.write(`keygen: ${message}\n`);
  process.exit(1);
};
const [role, dir] = process.argv.slice(2);
if ((role !== "entry" && role !== "exit") || !dir) fail("usage: keygen.ts <entry|exit> <dir>");

function keypairBytes(): number[] {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  return [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
}
const addressOf = async (bytes: number[]) => (await createKeyPairSignerFromBytes(Uint8Array.from(bytes))).address;

const files = ["mnemonic", "fee-payer.json", role === "entry" ? "wallet.json" : "hot-wallets.json", "addresses"];
for (const name of files) {
  if (await access(join(dir!, name)).then(() => true, () => false)) fail(`${name} exists; keys are never overwritten`);
}
const write = (name: string, text: string) => writeFile(join(dir!, name), text, { mode: 0o600, flag: "wx" });

await write("mnemonic", generateMnemonic());
const feePayer = keypairBytes();
await write("fee-payer.json", JSON.stringify(feePayer));
const lines = [`fee-payer ${await addressOf(feePayer)}`];
if (role === "entry") {
  const wallet = keypairBytes();
  await write("wallet.json", JSON.stringify(wallet));
  lines.push(`wallet ${await addressOf(wallet)}`);
} else {
  const hot = [keypairBytes(), keypairBytes(), keypairBytes()];
  await write("hot-wallets.json", JSON.stringify(hot));
  for (const bytes of hot) lines.push(`hot-wallet ${await addressOf(bytes)}`);
}
await writeFile(join(dir!, "addresses"), `${lines.join("\n")}\n`, { mode: 0o644, flag: "wx" });
process.stdout.write(`${lines.join("\n")}\n`);
