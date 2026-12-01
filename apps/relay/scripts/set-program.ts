// pnpm relay:set-program <programId>: writes VAULT_PROGRAM_ID into
// apps/relay/wrangler.toml and redeploys the relay (deploy.ts), which then
// accepts vault transactions for that program. Commit the changed
// wrangler.toml afterwards.
//
//   node apps/relay/scripts/set-program.ts <programId>

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getBase58Encoder, isAddress } from "@solana/kit";
import { RELAY } from "./cloudflare.ts";
import { deployRelay } from "./deploy.ts";

const program = process.argv[2]?.trim() ?? "";
if (!isAddress(program) || getBase58Encoder().encode(program).length !== 32) {
  process.stderr.write("usage: pnpm relay:set-program <programId>   (a base58 Solana address)\n");
  process.exit(2);
}
const path = join(RELAY, "wrangler.toml");
const before = readFileSync(path, "utf8");
const line = /^VAULT_PROGRAM_ID = "[^"]*"$/m;
if (!line.test(before)) throw new Error("apps/relay/wrangler.toml has no VAULT_PROGRAM_ID line");
writeFileSync(path, before.replace(line, `VAULT_PROGRAM_ID = "${program}"`));
process.stdout.write(`apps/relay/wrangler.toml: VAULT_PROGRAM_ID = "${program}"\n`);
const live = await deployRelay();
process.stdout.write(`relay: ${live.url} now relays transactions for ${program}; commit apps/relay/wrangler.toml\n`);
