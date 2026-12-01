// The relay's deploy commands: runs the relay's pinned wrangler with its
// output captured (printed only on failure, with account ids and e-mail
// addresses masked, so account details stay out of the log).

import { spawn } from "node:child_process";
import { join } from "node:path";

export const RELAY = join(new URL("..", import.meta.url).pathname);

export class WranglerFailed extends Error {}

/** Runs `wrangler args…` from `cwd` (an app with wrangler installed) and returns its output. */
export function wrangler(cwd: string, args: readonly string[], options: { input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(join(cwd, "node_modules", ".bin", "wrangler"), args, {
      cwd,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", FORCE_COLOR: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stdin.end(options.input ?? "");
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(output);
      else {
        process.stderr.write(output.replace(/\b[0-9a-f]{32}\b/g, "<account>").replace(/[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>"));
        reject(new WranglerFailed(`wrangler ${args.slice(0, 3).join(" ")} failed (exit ${code})`));
      }
    });
  });
}

/** Fails early, without printing who is logged in, when wrangler has no valid login. */
export async function requireLogin(cwd: string): Promise<void> {
  const output = await wrangler(cwd, ["whoami"]).catch(() => "");
  if (!/You are logged in/i.test(output)) throw new WranglerFailed("wrangler is not logged in: run `pnpm --filter b2-relay exec wrangler login` first");
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
