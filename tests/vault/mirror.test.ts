import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { B2Error, DEFAULT_VAULT_ARTIFACTS, assertUnspent, callVaultHelper } from "b2-core";

const run = promisify(execFile);
const VAULT_DIR = join(new URL("../..", import.meta.url).pathname, "programs", "vault");
const RAW = { ...DEFAULT_VAULT_ARTIFACTS, proverBin: join(VAULT_DIR, "target", "release", "vault-prover-raw") };

type Fixture = { treeAccount: Uint8Array; tree: Uint8Array; poolProgram: Uint8Array; transactions: unknown[]; applied: Uint8Array[]; pending: Uint8Array[] };
type Mirrored = { status: string; detail: string; nullifier: { batchUpdates: number | bigint; historyEqual: boolean }; utxo: { historyEqual: boolean }; nonInclusion: { spent: boolean; inTree: boolean; queued: boolean }[] };

describe("tree mirror, offline (milestone 7)", () => {
  it("Rust: replay of synthetic batch updates in the program's event format", { timeout: 900_000 }, async () => {
    const { stdout, stderr } = await run("cargo", ["test", "--release", "-p", "vault-prover", "mirror::"], { cwd: VAULT_DIR, maxBuffer: 32 * 1024 * 1024, timeout: 900_000 });
    const output = `${stdout}\n${stderr}`;
    expect(output).toMatch(/test result: ok\. 5 passed/);
    for (const name of ["the_empty_nullifier_tree_has_the_pools_initial_root", "batch_updates_replay_to_the_chain_roots", "a_nullifier_in_an_applied_batch_or_in_the_queue_is_spent", "a_changed_output_or_a_wrong_update_root_is_a_mismatch", "missing_transactions_leave_the_mirror_behind"]) {
      expect(output).toContain(`mirror::tests::${name} ... ok`);
    }
  });

  it("7(b) at unit level: after a batch containing a nullifier, the wallet reports ALREADY_SPENT", { timeout: 120_000 }, async () => {
    const fixture = (await callVaultHelper(RAW, "mirrorFixture", { batches: 2 })) as Fixture;
    const state = (await callVaultHelper(DEFAULT_VAULT_ARTIFACTS, "mirror", {
      treeAccount: fixture.treeAccount,
      tree: fixture.tree,
      poolProgram: fixture.poolProgram,
      transactions: fixture.transactions,
      leaves: [],
      values: [fixture.applied[5]!, fixture.pending[0]!, new Uint8Array(32).fill(3)],
    })) as Mirrored;
    expect(state.status, state.detail).toBe("match");
    expect(Number(state.nullifier.batchUpdates)).toBe(2);
    expect(state.nullifier.historyEqual && state.utxo.historyEqual).toBe(true);
    const [applied, queued, fresh] = state.nonInclusion;
    expect(applied).toMatchObject({ spent: true, inTree: true });
    expect(queued).toMatchObject({ spent: true, inTree: false, queued: true });
    expect(fresh).toMatchObject({ spent: false });
    let refused: unknown;
    try {
      assertUnspent([applied!]);
    } catch (error) {
      refused = error;
    }
    expect(refused instanceof B2Error && refused.code === "ALREADY_SPENT").toBe(true);
    expect(() => assertUnspent([fresh!])).not.toThrow();
  });
});
