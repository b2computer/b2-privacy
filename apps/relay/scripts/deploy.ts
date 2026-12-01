// pnpm relay:deploy: sets a fresh RELAY_IP_SALT secret (the per-deploy salt
// client addresses are hashed with; it is never printed), deploys the relay
// Worker as apps/relay/wrangler.toml describes it, then checks the live relay: /v1/info answers (once the
// secrets are set) and /v1/submit refuses a well-formed transaction with
// NOT_ALLOWED while VAULT_PROGRAM_ID is empty, or garbage with BAD_TX once
// it is set. Prints the relay's URL and the fee payer's public address only.
//
//   node apps/relay/scripts/deploy.ts

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from "@solana/kit";
import { RELAY, requireLogin, sleep, wrangler } from "./cloudflare.ts";

export function configuredProgram(): string {
  return /^VAULT_PROGRAM_ID = "([^"]*)"$/m.exec(readFileSync(join(RELAY, "wrangler.toml"), "utf8"))?.[1] ?? "";
}

/** An unsigned, well-formed transaction with `feePayer` as fee payer: one compute-budget instruction. */
function sample(feePayer: Address): string {
  const data = new Uint8Array([2, 0x40, 0x0d, 0x03, 0x00]);
  return getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), message),
        (message) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as never, lastValidBlockHeight: 0n }, message),
        (message) => appendTransactionMessageInstructions([{ programAddress: address("ComputeBudget111111111111111111111111111111"), data }], message),
      ),
    ),
  );
}

export interface LiveRelay {
  readonly url: string;
  readonly feePayer: string | undefined;
}

/** Checks the deployed relay; the fee payer is undefined while the secrets are not set. */
export async function checkRelay(url: string): Promise<LiveRelay> {
  const program = configuredProgram();
  let info: Response | undefined;
  for (let attempt = 0; attempt < 20; attempt++) {
    info = await fetch(`${url}/v1/info`).catch(() => undefined);
    if (info && (info.status === 200 || info.status === 503)) break;
    await sleep(3000);
  }
  if (!info) throw new Error(`${url}/v1/info does not answer`);
  const body = (await info.json()) as { feePayer?: string; maxCostLamports?: number; error?: string };
  if (info.status === 200 && (typeof body.feePayer !== "string" || typeof body.maxCostLamports !== "number")) throw new Error(`/v1/info answered ${JSON.stringify(body)}`);
  const feePayer = info.status === 200 ? body.feePayer : undefined;
  process.stdout.write(feePayer ? `/v1/info: fee payer ${feePayer}, max cost ${body.maxCostLamports} lamports\n` : "/v1/info: secrets not set yet (503 NOT_CONFIGURED)\n");
  const transaction = program ? "AAAA" : sample(address(feePayer ?? "11111111111111111111111111111111"));
  const submit = await fetch(`${url}/v1/submit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction }) });
  const answer = (await submit.json()) as { error?: string };
  const expected = program ? "BAD_TX" : feePayer ? "NOT_ALLOWED" : undefined;
  if (expected && answer.error !== expected) throw new Error(`/v1/submit answered ${submit.status} ${JSON.stringify(answer)}, expected ${expected}`);
  if (!expected && answer.error !== "NOT_ALLOWED") throw new Error(`/v1/submit answered ${submit.status} ${JSON.stringify(answer)}, expected NOT_ALLOWED`);
  process.stdout.write(`/v1/submit: ${submit.status} ${answer.error} (VAULT_PROGRAM_ID ${program ? program : "empty"})\n`);
  return { url, feePayer };
}

export async function deployRelay(): Promise<LiveRelay> {
  await requireLogin(RELAY);
  await wrangler(RELAY, ["secret", "put", "RELAY_IP_SALT"], { input: randomBytes(32).toString("hex") });
  const output = await wrangler(RELAY, ["deploy"]);
  const url = /https:\/\/b2-relay\.[a-z0-9-]+\.workers\.dev/.exec(output)?.[0];
  if (!url) throw new Error("wrangler deploy did not report the workers.dev address");
  process.stdout.write(`deployed the relay to ${url}\n`);
  return checkRelay(url);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const live = await deployRelay();
  process.stdout.write(`relay: ${live.url}\nfee payer: ${live.feePayer ?? "(set RELAY_KEYPAIR and RPC_URL with wrangler secret put)"}\n`);
}
