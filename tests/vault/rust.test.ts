import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const VAULT_DIR = join(new URL("../..", import.meta.url).pathname, "programs", "vault");

async function cargoTest(args: readonly string[]): Promise<string> {
  const { stdout, stderr } = await run("cargo", ["test", "--release", ...args], {
    cwd: VAULT_DIR,
    env: process.env,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 900_000,
  });
  return `${stdout}\n${stderr}`;
}

describe("programs/vault Rust tests", () => {
  it("circuit, constant and error-code tests (no localnet)", async () => {
    const output = await cargoTest(["-p", "vault-program", "--features", "circuits,test-keys", "--test", "circuits", "--test", "constants"]);
    expect(output).toMatch(/test result: ok\. 13 passed/);
    expect(output).toMatch(/test result: ok\. 3 passed/);
  });

  it("vault deposit then partial release through the Rust client (localnet)", async () => {
    const output = await cargoTest(["-p", "vault-tests", "--test", "vault"]);
    expect(output).toContain("test deposit_then_release_by_secret ... ok");
  });
});
