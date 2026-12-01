import { spawn, type ChildProcess } from "node:child_process";
import { openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "../helpers/paths.js";

const healthy = (url: string) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getIndexerHealth" }) })
    .then(async (response) => (await response.text()).includes('"result"'))
    .catch(() => false);

/**
 * Starts the indexer again (milestone 8 stops it) with the command line
 * `zolana dev start` used, for the harness's own reads only. It indexes from
 * the current slot. Returns how to stop it again.
 */
export async function restartIndexer(url: string): Promise<{ restarted: boolean; stop: () => Promise<void> }> {
  if (await healthy(url)) return { restarted: false, stop: async () => undefined };
  const started = (await readFile(join(ROOT, ".localnet", "logs", "dev-start.out"), "utf8")).match(/^Starting Photon: (.+)$/m);
  if (!started) throw new Error("no Photon command line in .localnet/logs/dev-start.out");
  const [bin, ...args] = started[1]!.trim().split(/\s+/);
  const log = openSync(join(ROOT, ".localnet", "logs", "photon-m9.log"), "a");
  const child: ChildProcess = spawn(bin!, args, { stdio: ["ignore", log, log] });
  for (let tries = 0; !(await healthy(url)); tries++) {
    if (tries > 120 || child.exitCode !== null) throw new Error("the indexer did not come up");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return {
    restarted: true,
    stop: async () => {
      child.kill();
      for (let tries = 0; (await healthy(url)) && tries < 40; tries++) await new Promise((resolve) => setTimeout(resolve, 250));
    },
  };
}
