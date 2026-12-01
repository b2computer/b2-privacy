import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const ROOT = new URL("../..", import.meta.url).pathname;
const CHECK = join(ROOT, "scripts", "check-rename.sh");
/** The last commit before the rename to B2. */
const BEFORE_RENAME = "2bbae95";

/** One planted line per old-name pattern the check must catch. */
const PLANTED: Readonly<Record<string, string>> = {
  "planted/name.md": "# Who · Report",
  "planted/type.ts": "const wallet: WhoWallet = open();",
  "planted/error.ts": "throw new WhoError(code);",
  "planted/package.json": '{ "dependencies": { "who-core": "workspace:*" } }',
  "planted/prefix.ts": 'const PREFIX = "who:";',
  "planted/slug.rs": "fn who_secret() {}",
  "planted/constant.ts": "process.env.WHO_RUN_STARTED;",
  "planted/earlier.md": "The 50x wallet.",
  "planted/slug50.ts": 'import { x } from "fiftyx-core";',
  "planted/type50.ts": "class FiftyXWallet {}",
  "planted/constant50.ts": "const FIFTYX_PREFIX = 1;",
};

/** Lines the check must leave alone: English words, encoded bytes, excluded paths. */
const CLEAN: Readonly<Record<string, string>> = {
  "english.md": "Whoever holds the key, whose wallet, the whole run, whom it pays; who signs.",
  "numbers.md": "It is 250x faster; 0x50 is hex.",
  "evidence.json": '{ "rawTransactionBase64": "AQ+50xQ/WhoA+Who+z50x" }',
  "programs/vault/base/src/lib.rs": "// Who · upstream",
  "apps/site/index.html": "<title>Who</title> who:",
};

async function check(root: string): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await run("bash", [CHECK, root]);
    return { ok: true, output: `${stdout}${stderr}` };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
  }
}

async function fixture(files: Readonly<Record<string, string>>, allowlist = ""): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "b2-rename-"));
  dirs.push(root);
  await run("git", ["init", "-q", root]);
  for (const [path, content] of Object.entries({ ...files, "scripts/rename-allowlist.txt": allowlist })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `${content}\n`);
  }
  return root;
}

const dirs: string[] = [];

describe("rename to B2", () => {
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  it("check-rename.sh fails on every old-name pattern and leaves English, encoded bytes and excluded paths alone", async () => {
    const result = await check(await fixture({ ...PLANTED, ...CLEAN }));
    expect(result.ok).toBe(false);
    for (const path of Object.keys(PLANTED)) expect(result.output, path).toContain(`${path}:1:`);
    for (const path of Object.keys(CLEAN)) expect(result.output, path).not.toContain(path);
    expect(result.output).toContain(`${Object.keys(PLANTED).length} failure(s)`);

    const clean = await check(await fixture(CLEAN));
    expect(clean.output).toContain("no old names outside the allowlist");
    expect(clean.ok).toBe(true);
  });

  it("check-rename.sh catches an old name in a file path", async () => {
    const result = await check(await fixture({ "docs/who_notes.md": "notes" }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("docs/who_notes.md: the file path carries an old name");
  });

  it("an allowlist entry allows one occurrence only with a reason, and a stale entry fails", async () => {
    const planted = { "planted/prefix.ts": PLANTED["planted/prefix.ts"]! };
    const allowed = await check(await fixture(planted, 'planted/prefix.ts | const PREFIX = | fixture: an allowed occurrence\n'));
    expect(allowed.ok).toBe(true);

    const reasonless = await check(await fixture(planted, "planted/prefix.ts | const PREFIX = |\n"));
    expect(reasonless.ok).toBe(false);
    expect(reasonless.output).toContain("every entry needs a reason");

    const stale = await check(await fixture(planted, "planted/prefix.ts | const PREFIX = | allowed\nother.ts | nothing | matches nothing\n"));
    expect(stale.ok).toBe(false);
    expect(stale.output).toContain("stale entry, allows nothing: other.ts | nothing");
  });

  it("programs/vault/base/ is byte-identical to before the rename and to upstream", async () => {
    const hasBaseCommit = await run("git", ["-C", ROOT, "cat-file", "-e", `${BEFORE_RENAME}^{commit}`]).then(
      () => true,
      () => false,
    );
    if (hasBaseCommit) await run("git", ["-C", ROOT, "diff", "--quiet", BEFORE_RENAME, "--", "programs/vault/base"]);
    const { stdout } = await run("git", ["-C", ROOT, "status", "--porcelain", "--", "programs/vault/base"]);
    expect(stdout).toBe("");
    await run("shasum", ["-a", "256", "--check", "--quiet", "UPSTREAM.sha256"], { cwd: join(ROOT, "programs", "vault", "base") });
  });
});
