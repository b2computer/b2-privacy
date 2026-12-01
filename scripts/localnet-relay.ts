// The fee relay (apps/relay) under `wrangler dev` on localnet, with a fresh
// test key and its own state; its fee payer is airdropped. Limits come from
// `limits` (the relay's env vars); tests that send many transactions raise
// the per-address limit. Nothing is printed.

import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lamports, type Address } from "@solana/kit";
import { connect, endpointsFromEnv } from "b2-core";
import { freePort } from "./localnet-mm.ts";

const ROOT = new URL("..", import.meta.url).pathname;

export interface LocalnetRelay {
  readonly url: string;
  readonly feePayer: Address;
  stop(): Promise<void>;
}

/** Many submissions from one address: the tests' and the demo's. */
export const GENEROUS_LIMITS = { RELAY_IP_LIMIT_PER_HOUR: "100000", RELAY_DAILY_CAP_LAMPORTS: "1000000000000" } as const;

export async function startRelay(options: { port: number; limits?: Record<string, string>; fund?: boolean; programId?: string }): Promise<LocalnetRelay> {
  const dir = process.env["B2_RELAY_DIR"] ?? join(ROOT, "apps", "relay");
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { d: string; x: string };
  const secret = [...Buffer.from(jwk.d, "base64url"), ...Buffer.from(jwk.x, "base64url")];
  const temp = await mkdtemp(join(tmpdir(), "b2-relay-"));
  const envFile = join(temp, "relay.env");
  const settings = { RELAY_KEYPAIR: JSON.stringify(secret), RPC_URL: endpointsFromEnv().solanaRpcUrl, RELAY_IP_SALT: randomBytes(16).toString("hex"), ...options.limits };
  await writeFile(envFile, Object.entries(settings).map(([name, value]) => `${name}="${value.replaceAll('"', '\\"')}"`).join("\n") + "\n", { mode: 0o600 });
  const vault = options.programId ?? /export const VAULT_PROGRAM_ID = address\("([^"]+)"\)/.exec(await readFile(join(ROOT, "packages", "core", "src", "vault", "vault.ts"), "utf8"))![1]!;
  const inspector = await freePort();
  const child: ChildProcess = spawn(join(dir, "node_modules", ".bin", "wrangler"), ["dev", "--ip", "127.0.0.1", "--port", String(options.port), "--inspector-port", String(inspector), "--persist-to", join(temp, "state"), "--env-file", envFile, "--show-interactive-dev-session=false", "--var", `VAULT_PROGRAM_ID:${vault}`], {
    cwd: dir,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const logs: string[] = [];
  child.stdout!.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  child.stderr!.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  const url = `http://127.0.0.1:${options.port}`;
  const stop = async () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {
      // already gone
    }
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  };
  for (let attempt = 0; attempt < 240; attempt++) {
    const info = await fetch(`${url}/v1/info`).then((response) => (response.ok ? (response.json() as Promise<{ feePayer: string }>) : undefined), () => undefined);
    if (info) {
      if (options.fund !== false) {
        const conn = await connect();
        await conn.client.confirmTransaction(await conn.client.solanaRpc.requestAirdrop(info.feePayer as Address, lamports(20_000_000_000n)).send());
      }
      return { url, feePayer: info.feePayer as Address, stop };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await stop();
  throw new Error(`the relay did not start: ${logs.join("").split("\n").slice(-8).join(" | ").replace(/https?:\/\/\S+/g, "<url>")}`);
}
