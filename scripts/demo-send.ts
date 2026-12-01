// pnpm demo:send — localnet "Send privately" in the web app.
// Starts the stack if needed, the config account, two market makers, the
// relay, the web app with the flag on. Prints only the URL.

import { spawnSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { endpointsFromEnv } from "b2-core";
import { serveApp } from "../apps/web/tests/serve.ts";
import { startLocalnetMms } from "./localnet-mm.ts";
import { GENEROUS_LIMITS, startRelay } from "./localnet-relay.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const PORT = 5173;
const RELAY_PORT = 8790;
const say = (text: string) => process.stdout.write(`${text}\n`);

async function localnet(): Promise<void> {
  const endpoints = endpointsFromEnv();
  const ok = await fetch(endpoints.solanaRpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }) })
    .then((response) => response.json() as Promise<{ result?: string }>)
    .then((body) => body.result === "ok", () => false);
  if (ok) {
    say("localnet: already running");
    return;
  }
  const started = spawnSync("bash", [join(ROOT, "scripts", "localnet.sh"), "start"], { stdio: ["ignore", "inherit", "inherit"] });
  if (started.status !== 0) throw new Error("the localnet did not start");
}

async function configAccount(): Promise<void> {
  const result = spawnSync(process.execPath, ["--import", join(ROOT, "scripts", "resolve-ts.mjs"), join(ROOT, "scripts", "localnet-config.ts")], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error("the config account step failed");
}

await localnet();
await configAccount();
const work = join(ROOT, ".cache", "demo-send");
// Fresh market makers each run: their sessions belong to this localnet's ledger.
await rm(work, { recursive: true, force: true });
await mkdir(work, { recursive: true });
const mms = await startLocalnetMms(work);
const relay = await startRelay({ port: RELAY_PORT, limits: GENEROUS_LIMITS });
const dist = join(work, "web");
const built = spawnSync(process.execPath, [join(ROOT, "apps", "web", "scripts", "build.ts"), "--out", dist, "--relay", relay.url, "--entry-mm", mms.entryUrl, "--exit-mm", mms.exitUrl], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
if (built.status !== 0) throw new Error("the web app did not build");
await serveApp(dist, { port: PORT, host: "127.0.0.1" });
say(`http://localhost:${PORT}/`);
const stop = () => void Promise.all([mms.stop(), relay.stop()]).finally(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
await new Promise(() => undefined);
