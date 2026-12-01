import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { getBase58Decoder } from "@solana/kit";
import { generateMnemonic } from "b2-core";
import { afterAll, describe, expect, it } from "vitest";
import { SOLANA_ALLOWLIST } from "../../scripts/anon-rules.ts";

const run = promisify(execFile);
const ROOT = new URL("../..", import.meta.url).pathname;
const WORDLIST = join("packages", "core", "node_modules", "@scure", "bip39", "wordlists", "english.js");
const base58 = (bytes: Uint8Array) => getBase58Decoder().decode(bytes);

/** One sample per category, put together at run time so this file holds none of them. */
function planted(): Record<string, { rule: string; content: string | Uint8Array }> {
  const pngText = Buffer.concat([Buffer.from("Author"), Buffer.from([0]), Buffer.from("someone")]);
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
  };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Buffer.alloc(13)), chunk("tEXt", pngText), chunk("IEND", Buffer.alloc(0))]);
  return {
    "identity/email.md": { rule: "email", content: `Contact ${["someone", "mail.org"].join("@")}.` },
    "identity/path.md": { rule: "outside-path", content: `Built in ${["", "Users", "someone", "b2"].join("/")}.` },
    "net/ipv4.md": { rule: "ip-address", content: `Server at ${[10, 20, 30, 40].join(".")}.` },
    "net/host.md": { rule: "hostname", content: `See ${["https:/", ["build", "corp", "net"].join(".")].join("/")}/status.` },
    "net/cloud.md": { rule: "hostname", content: `Deployed to ${["b2-app", "acct", "workers", "dev"].join(".")}.` },
    "net/keyed.md": { rule: "keyed-url", content: `RPC ${["https:/", "api.mainnet-beta.solana.com"].join("/")}/?${["api-key", "a1b2c3d4"].join("=")}` },
    "keys/pem.md": { rule: "private-key", content: ["-----BEGIN", "PRIVATE KEY-----"].join(" ") },
    "keys/bytes.json": { rule: "private-key", content: JSON.stringify([...randomBytes(64)]) },
    "keys/seed.md": { rule: "seed-phrase", content: `Phrase: ${generateMnemonic()}` },
    "keys/path.md": { rule: "key-path", content: `Load ${["~", ".config", "solana", "id"].join("/")}.json.` },
    "solana/address.md": { rule: "solana-address", content: `Owner ${base58(randomBytes(32))}.` },
    "solana/signature.md": { rule: "solana-signature", content: `Signed ${base58(randomBytes(64))}.` },
    "people/company.md": { rule: "company", content: `Built by ${["Acme Holdings", "LLC"].join(" ")}.` },
    "people/phone.md": { rule: "phone", content: `Call ${["+1", "415", "555", "0100"].join(" ")}.` },
    "people/postal.md": { rule: "postal-address", content: `Write to ${["1600", "Main", "Street"].join(" ")}.` },
    "people/handle.md": { rule: "handle", content: `Thanks ${["", "someone"].join("@")} and ${["github.com", "someone-else"].join("/")}.` },
    "images/logo.png": { rule: "image-metadata", content: png },
    "images/icon.svg": { rule: "image-metadata", content: `<svg xmlns="${["http:/", "www.w3.org", "2000", "svg"].join("/")}"><${"metadata"}>x</${"metadata"}></svg>` },
  };
}

/** Values every category allows. */
function allowed(): string {
  const program = SOLANA_ALLOWLIST["release"]![0]!;
  return [
    `Program ${program}, placeholder ${"Sponsor".padEnd(44, "1")}.`,
    `Validator at ${[127, 0, 0, 1].join(".")}:8899 and ${[192, 0, 2, 7].join(".")}.`,
    `Site ${["https:/", "app.b2privacy.org"].join("/")}, RPC ${["https:/", "rpc.example.invalid"].join("/")}/?key=x.`,
    `Author ${["dev", "b2.invalid"].join("@")}.`,
    `Test phrase: ${[...Array<string>(11).fill("abandon"), "about"].join(" ")}.`,
    `Usage: --keypair <${"keypair"}.json>`,
  ].join("\n");
}

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function guard(files: Readonly<Record<string, string | Uint8Array>>): Promise<{ ok: boolean; hits: { file: string; rule: string }[] }> {
  const root = await mkdtemp(join(tmpdir(), "b2-anon-"));
  dirs.push(root);
  await run("git", ["init", "-q", root]);
  for (const name of ["check-anon.ts", "anon-rules.ts"]) {
    await mkdir(join(root, "scripts"), { recursive: true });
    await copyFile(join(ROOT, "scripts", name), join(root, "scripts", name));
  }
  const exceptions = JSON.parse(await readFile(join(ROOT, "scripts", "anon-exceptions.json"), "utf8")) as Record<string, unknown>;
  await writeFile(join(root, "scripts", "anon-exceptions.json"), JSON.stringify({ ...exceptions, generatedSolanaFiles: [] }));
  await mkdir(dirname(join(root, WORDLIST)), { recursive: true });
  await copyFile(join(ROOT, WORDLIST), join(root, WORDLIST));
  await writeFile(join(root, ".gitignore"), "packages/core/node_modules/\n");
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  const out = join(root, "out.json");
  const ok = await run(process.execPath, [join(root, "scripts", "check-anon.ts"), "--no-bundle", "--json", out]).then(
    () => true,
    () => false,
  );
  const summary = JSON.parse(await readFile(out, "utf8")) as { hits: { file: string; rule: string }[] };
  return { ok, hits: summary.hits.filter((hit) => hit.file !== "out.json") };
}

describe("check-anon", () => {
  it("catches one sample of every private category", async () => {
    const samples = planted();
    const result = await guard(Object.fromEntries(Object.entries(samples).map(([path, sample]) => [path, sample.content])));
    expect(result.ok).toBe(false);
    for (const [path, sample] of Object.entries(samples)) {
      expect(result.hits.some((hit) => hit.file === path && hit.rule === sample.rule), `${path}: ${sample.rule}`).toBe(true);
    }
  });

  it("passes the allowlisted values: B2's programs, placeholders, loopback and documentation ranges, the public site, the project identity and public test vectors", async () => {
    const result = await guard({ "docs/allowed.md": allowed() });
    expect(result.hits).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
