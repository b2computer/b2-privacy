// Fails if a tracked file, a promoted evidence file or the packaged app bundle
// carries personal or machine data. The values it looks for are read at run
// time only and never printed: the user name, home directory, host name and
// local network addresses of this machine, the name and email of the global
// and repository git config, and every author and committer of the history.
// It reports the file and line (or byte offset) and the rule, never the value.
//
//   node scripts/check-anon.ts [--bundle <B2.app>] [--json <file>]
//
// Rules (exceptions are data, in scripts/anon-exceptions.json):
//   identity        a value above, anywhere (text and binaries, inside app.asar too).
//                   A value shorter than 5 characters is matched as a whole word in
//                   text, and in binaries only inside a path under a user root.
//   email           an email address in our own text: tracked files, promoted
//                   evidence, the app's own code in the bundle.
//   outside-path    an absolute path outside the repository: in text, a path under
//                   a filesystem root; in binaries, a path under a user root.
//   time-zone       in text, this machine's time zone name or a date-time with a
//                   non-zero UTC offset.
//   public rules    in the repository's own text (scripts/anon-rules.ts): IP addresses,
//                   hostnames and cloud accounts, keyed URLs, private keys, seed phrases,
//                   key file paths, Solana addresses and signatures outside the built-in
//                   allowlist, companies, phones, postal addresses, handles; and image
//                   metadata. Licence texts are checked for keys and hosts only.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, networkInterfaces, userInfo } from "node:os";
import { join, relative } from "node:path";
import { IMAGE_FILE, LICENCE_FILE, imageHasMetadata, scanPublicText, type PublicRule } from "./anon-rules.ts";

const ROOT = join(new URL("..", import.meta.url).pathname);
const EXCEPTIONS = join(ROOT, "scripts", "anon-exceptions.json");
const OWN_IDENTITY = new Set(["b2", "dev@b2.invalid", "github", "dependabot[bot]"]);
const GITHUB_BOT_EMAIL = ["noreply", "github.com"].join("@");
const SHORT = 5;

type Rule = "identity" | "email" | "outside-path" | "time-zone" | PublicRule;
interface Hit {
  readonly file: string;
  readonly where: string;
  readonly rule: Rule;
}
interface PatternException {
  readonly pattern: string;
  readonly reason: string;
}
interface FileException {
  readonly file: string;
  readonly sha256: string;
  readonly matches: number;
  readonly reason: string;
}
interface Exceptions {
  /** Absolute paths in text that are standard locations of the operating system, not of this machine. */
  readonly osPaths: readonly PatternException[];
  /** Email addresses allowed in our own text. */
  readonly emails: readonly PatternException[];
  /** Bundle files exempt from the email rule only: unchanged from a lockfile-pinned dependency, or a runtime licence file. */
  readonly emailExemptFiles: readonly (PatternException | FileException)[];
  /** Bundle files of numeric data (circuits, proving keys): the identity rule only. */
  readonly dataFiles: readonly PatternException[];
  /** Upstream artifacts that carry their builder's path: the user-root path rule only, by hash and exact count. */
  readonly userRootPathFiles: readonly FileException[];
  /** Files the public rules skip: lockfiles and upstream code, unchanged from their source. */
  readonly publicRuleExemptFiles: readonly PatternException[];
  /** Generated test data whose Solana values are random: the Solana rules only, by hash and exact count. */
  readonly generatedSolanaFiles: readonly FileException[];
}

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const bundle = option("--bundle") ?? join(ROOT, "apps", "desktop", "out", "B2-darwin-arm64", "B2.app");
const jsonOut = option("--json");
const exceptions = JSON.parse(readFileSync(EXCEPTIONS, "utf8")) as Exceptions;

// ---- the values, read now, kept in memory only -------------------------------------------
function git(...argv: string[]): string {
  try {
    return execFileSync("git", argv, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}
const values = new Set<string>();
const add = (value: string | undefined) => {
  const trimmed = value?.trim();
  const lower = trimmed?.toLowerCase();
  if (trimmed && lower && !OWN_IDENTITY.has(lower) && lower !== GITHUB_BOT_EMAIL && !lower.endsWith(".noreply.github.com")) values.add(trimmed);
};
const username = userInfo().username;
if (!(process.env["GITHUB_ACTIONS"] === "true" && username === "runner")) add(username);
add(homedir());
add(hostname());
add(hostname().split(".")[0]);
for (const entries of Object.values(networkInterfaces())) {
  for (const entry of entries ?? []) {
    if (entry.internal) continue;
    add(entry.address.split("%")[0]);
    if (entry.mac && entry.mac !== "00:00:00:00:00:00") add(entry.mac);
  }
}
for (const scope of ["--global", "--local"]) for (const key of ["user.name", "user.email"]) add(git("config", scope, key));
for (const line of git("log", "HEAD", "--format=%an%x00%ae%x00%cn%x00%ce").split("\n")) for (const part of line.split("\0")) add(part);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zoneName = zone && !/^(UTC|Etc\/|GMT)/.test(zone) ? zone.toLowerCase() : undefined;
const OFFSET_TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?[+-](?!00:?00)\d{2}:?\d{2}(?![0-9])/;
const long = [...values].filter((value) => value.length >= SHORT);
const short = [...values].filter((value) => value.length < SHORT);

// ---- matchers ------------------------------------------------------------------------------
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Directories that hold one user's files; built from names so this source holds no path itself.
const HOMES = ["Users", "home", "Volumes"].map((name) => `\\/${name}`).join("|");
const USER_ROOT = `(?:${HOMES})\\/[A-Za-z0-9._ -]+\\/|\\/root\\/|\\/private\\/var\\/folders\\/`;
const userRootPath = new RegExp(`(?<![A-Za-z0-9_.~-])(?:${USER_ROOT})`, "g");
const shortInUserRoot = short.map((value) => new RegExp(`(?:${HOMES})\\/${escape(value)}(?:\\/|\\b)`, "i"));
const shortWord = short.map((value) => new RegExp(`(?<![A-Za-z0-9_])${escape(value)}(?![A-Za-z0-9_])`, "i"));
const longText = long.map((value) => value.toLowerCase());
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const FS_ROOTS = "Users|home|root|private|var|tmp|opt|Volumes|Applications|Library|System|etc|usr|bin|sbin|mnt|srv|nix|snap|dev|proc|run|media|cores|Network";
// A path from a filesystem root; not one after a variable (`${DIR}/bin`) or inside a URL or a longer name.
const ABSOLUTE = new RegExp(`(?<![A-Za-z0-9_.~/:@}$)*\\\\-])/(?:${FS_ROOTS})(?![A-Za-z0-9._-])(?:/[A-Za-z0-9._@+-]*)*|(?<![A-Za-z0-9])[A-Za-z]:\\\\[A-Za-z0-9._ -]+`, "g");
const osPaths = exceptions.osPaths.map((entry) => new RegExp(entry.pattern));
const allowedEmails = exceptions.emails.map((entry) => new RegExp(entry.pattern));
const used: Record<string, Map<string, number>> = { osPaths: new Map(), emails: new Map(), emailExemptFiles: new Map(), dataFiles: new Map(), userRootPathFiles: new Map(), publicRuleExemptFiles: new Map(), generatedSolanaFiles: new Map() };
const use = (kind: keyof typeof used, key: string) => used[kind]!.set(key, (used[kind]!.get(key) ?? 0) + 1);

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const isBinary = (bytes: Uint8Array) => bytes.subarray(0, 8192).includes(0) || !isUtf8(bytes);
function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

interface Scope {
  /** Our own text: tracked files, promoted evidence, the app's own code. */
  readonly own: boolean;
}

function scanText(file: string, text: string, scope: Scope, emails: Hit[], hits: Hit[]): void {
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const where = `line ${index + 1}`;
    const lower = line.toLowerCase();
    if (longText.some((value) => lower.includes(value)) || shortWord.some((pattern) => pattern.test(line))) hits.push({ file, where, rule: "identity" });
    if ((zoneName !== undefined && lower.includes(zoneName)) || OFFSET_TIME.test(line)) hits.push({ file, where, rule: "time-zone" });
    if (scope.own) {
      for (const match of line.matchAll(EMAIL)) {
        const allowed = exceptions.emails.find((_, at) => allowedEmails[at]!.test(match[0]));
        if (allowed) use("emails", allowed.pattern);
        else emails.push({ file, where, rule: "email" });
      }
    }
    for (const match of line.matchAll(ABSOLUTE)) {
      const allowed = exceptions.osPaths.find((_, at) => osPaths[at]!.test(match[0]));
      if (allowed) use("osPaths", allowed.pattern);
      else hits.push({ file, where, rule: "outside-path" });
    }
  });
}

/** Printable ASCII runs of a binary, with their byte offsets. */
function* strings(bytes: Uint8Array, min = 6): Generator<{ offset: number; text: string }> {
  let start = -1;
  for (let at = 0; at <= bytes.length; at++) {
    const byte = at < bytes.length ? bytes[at]! : 0;
    const printable = byte >= 0x20 && byte < 0x7f;
    if (printable && start < 0) start = at;
    if (!printable && start >= 0) {
      if (at - start >= min) yield { offset: start, text: Buffer.from(bytes.subarray(start, at)).toString("latin1") };
      start = -1;
    }
  }
}

function scanBinary(file: string, bytes: Uint8Array, scope: Scope, flags: { data: boolean; userRootException: FileException | undefined }, emails: Hit[], hits: Hit[]): void {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const value of long) {
    for (const variant of new Set([value, value.toLowerCase(), value.toUpperCase()])) {
      const needle = Buffer.from(variant, "utf8");
      for (let at = buffer.indexOf(needle); at >= 0; at = buffer.indexOf(needle, at + 1)) hits.push({ file, where: `byte ${at}`, rule: "identity" });
      const wide = Buffer.from(variant, "utf16le");
      for (let at = buffer.indexOf(wide); at >= 0; at = buffer.indexOf(wide, at + 1)) hits.push({ file, where: `byte ${at}`, rule: "identity" });
    }
  }
  if (flags.data) return;
  let userRoot = 0;
  const userRootHits: Hit[] = [];
  for (const { offset, text } of strings(bytes)) {
    if (shortInUserRoot.some((pattern) => pattern.test(text))) hits.push({ file, where: `byte ${offset}`, rule: "identity" });
    for (const match of text.matchAll(userRootPath)) {
      userRoot++;
      userRootHits.push({ file, where: `byte ${offset + (match.index ?? 0)}`, rule: "outside-path" });
    }
    if (scope.own) {
      for (const match of text.matchAll(EMAIL)) {
        const allowed = exceptions.emails.find((_, at) => allowedEmails[at]!.test(match[0]));
        if (allowed) use("emails", allowed.pattern);
        else emails.push({ file, where: `byte ${offset + (match.index ?? 0)}`, rule: "email" });
      }
    }
  }
  const exception = flags.userRootException;
  if (exception && exception.sha256 === sha256(bytes) && exception.matches === userRoot) {
    if (userRoot > 0) use("userRootPathFiles", exception.file);
  } else {
    hits.push(...userRootHits);
    if (exception) hits.push({ file, where: exception.sha256 === sha256(bytes) ? `${userRoot} user-root paths, ${exception.matches} recorded` : "sha256 differs from the recorded value", rule: "outside-path" });
  }
}

function scanFile(file: string, bytes: Uint8Array, scope: Scope, hits: Hit[], inBundle: boolean): void {
  const emailExemptEntry = inBundle ? exceptions.emailExemptFiles.find((entry) => ("sha256" in entry ? entry.file === file : new RegExp(entry.pattern).test(file))) : undefined;
  const dataEntry = inBundle ? exceptions.dataFiles.find((entry) => new RegExp(entry.pattern).test(file)) : undefined;
  if (dataEntry) use("dataFiles", dataEntry.pattern);
  const emails: Hit[] = [];
  if (isBinary(bytes)) {
    scanBinary(file, bytes, scope, { data: dataEntry !== undefined, userRootException: inBundle ? exceptions.userRootPathFiles.find((entry) => entry.file === file) : undefined }, emails, hits);
  } else {
    scanText(file, Buffer.from(bytes).toString("utf8"), scope, emails, hits);
  }
  if (emailExemptEntry === undefined) {
    hits.push(...emails);
  } else if (!("sha256" in emailExemptEntry)) {
    if (emails.length > 0) use("emailExemptFiles", emailExemptEntry.pattern);
  } else if (emailExemptEntry.sha256 === sha256(bytes) && emailExemptEntry.matches === emails.length) {
    if (emails.length > 0) use("emailExemptFiles", emailExemptEntry.file);
  } else {
    hits.push(...emails, { file, where: emailExemptEntry.sha256 === sha256(bytes) ? `${emails.length} email addresses, ${emailExemptEntry.matches} recorded` : "sha256 differs from the recorded value", rule: "email" });
  }
}

/** The files of an asar archive: an 8-byte size pickle, a JSON header pickle, then the files' bytes. */
function asarFiles(archive: Uint8Array): { path: string; bytes: Uint8Array }[] {
  const view = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const headerSize = view.readUInt32LE(4);
  const length = view.readUInt32LE(12);
  const header = JSON.parse(view.subarray(16, 16 + length).toString("utf8")) as { files: Record<string, unknown> };
  const base = 8 + headerSize;
  const out: { path: string; bytes: Uint8Array }[] = [];
  const walk = (node: { files?: Record<string, unknown> }, prefix: string) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const item = entry as { files?: Record<string, unknown>; offset?: string; size?: number; unpacked?: boolean; link?: string };
      if (item.files) walk(item, `${prefix}${name}/`);
      else if (!item.unpacked && item.link === undefined && item.offset !== undefined) {
        const start = base + Number(item.offset);
        out.push({ path: `${prefix}${name}`, bytes: archive.subarray(start, start + (item.size ?? 0)) });
      }
    }
  };
  walk(header, "");
  return out;
}

function walkDir(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...walkDir(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

const WORDLIST = join(ROOT, "packages", "core", "node_modules", "@scure", "bip39", "wordlists", "english.js");
const bip39 = new Set(existsSync(WORDLIST) ? (/`([a-z\n]+)`/.exec(readFileSync(WORDLIST, "utf8"))?.[1] ?? "").split("\n").filter(Boolean) : []);
if (bip39.size !== 2048) throw new Error("the BIP39 English word list is missing: run pnpm install");
const publicExempt = exceptions.publicRuleExemptFiles.map((entry) => ({ entry, pattern: new RegExp(entry.pattern) }));
const SOLANA_RULES: readonly Rule[] = ["solana-address", "solana-signature"];

/** The public rules on one of the repository's own files. */
function scanPublic(file: string, bytes: Uint8Array, hits: Hit[]): void {
  const exempt = publicExempt.find(({ pattern }) => pattern.test(file));
  if (exempt) {
    use("publicRuleExemptFiles", exempt.entry.pattern);
    return;
  }
  if (IMAGE_FILE.test(file)) {
    if (imageHasMetadata(file, bytes)) hits.push({ file, where: "file", rule: "image-metadata" });
    if (isBinary(bytes)) return;
  }
  if (isBinary(bytes)) return;
  const found = scanPublicText(Buffer.from(bytes).toString("utf8"), { bip39, licence: LICENCE_FILE.test(file) });
  const generated = exceptions.generatedSolanaFiles.find((entry) => entry.file === file);
  const solana = found.filter((hit) => SOLANA_RULES.includes(hit.rule));
  const other = found.filter((hit) => !SOLANA_RULES.includes(hit.rule));
  hits.push(...other.map((hit) => ({ file, where: `line ${hit.line}`, rule: hit.rule })));
  if (generated && generated.sha256 === sha256(bytes) && generated.matches === solana.length) {
    if (solana.length > 0) use("generatedSolanaFiles", generated.file);
    return;
  }
  hits.push(...solana.map((hit) => ({ file, where: `line ${hit.line}`, rule: hit.rule })));
  if (generated) hits.push({ file, where: generated.sha256 === sha256(bytes) ? `${solana.length} Solana lines, ${generated.matches} recorded` : "sha256 differs from the recorded value", rule: "solana-address" });
}

// ---- what is scanned -------------------------------------------------------------------------
const hits: Hit[] = [];
const counts = { tracked: 0, evidence: 0, bundle: 0, archives: 0, archived: 0 };
const repoFiles = new Set(
  [...git("ls-files", "-z").split("\0"), ...git("ls-files", "-z", "--others", "--exclude-standard").split("\0")].filter((file) => file && existsSync(join(ROOT, file)) && statSync(join(ROOT, file)).isFile()),
);
for (const file of repoFiles) {
  counts.tracked++;
  const bytes = readFileSync(join(ROOT, file));
  scanFile(file, bytes, { own: true }, hits, false);
  scanPublic(file, bytes, hits);
}
const evidenceDir = join(ROOT, "evidence");
for (const path of existsSync(evidenceDir) ? walkDir(evidenceDir) : []) {
  const file = relative(ROOT, path);
  if (file.startsWith("evidence/.run/") || repoFiles.has(file)) continue;
  counts.evidence++;
  const bytes = readFileSync(path);
  scanFile(file, bytes, { own: true }, hits, false);
  scanPublic(file, bytes, hits);
}
const bundleName = bundle.split("/").at(-1)!;
let bundleScanned = false;
if (existsSync(bundle)) {
  bundleScanned = true;
  for (const path of walkDir(bundle)) {
    const file = `B2.app/${relative(bundle, path)}`;
    const bytes = readFileSync(path);
    counts.bundle++;
    if (file.endsWith(".asar")) {
      counts.archives++;
      for (const inner of asarFiles(bytes)) {
        counts.archived++;
        const name = `${file}/${inner.path}`;
        scanFile(name, inner.bytes, { own: true }, hits, true);
      }
      continue;
    }
    scanFile(file, bytes, { own: true }, hits, true);
  }
}

const exceptionCounts = Object.fromEntries(
  Object.entries(used).map(([kind, map]) => [kind, { entries: (exceptions as unknown as Record<string, unknown[]>)[kind]!.length, used: map.size, matches: [...map.values()].reduce((sum, count) => sum + count, 0) }]),
);
const summary = {
  ok: hits.length === 0,
  scanned: { ...counts, bundle: bundleScanned ? counts.bundle : 0, bundleName: bundleScanned ? bundleName : null },
  values: { total: values.size, shorterThan5: short.length },
  exceptions: exceptionCounts,
  hits: hits.map((hit) => ({ file: hit.file, where: hit.where, rule: hit.rule })),
};
if (jsonOut) writeFileSync(jsonOut, `${JSON.stringify(summary, null, 2)}\n`);
for (const hit of hits) process.stdout.write(`check-anon: ${hit.file}: ${hit.where}: ${hit.rule}\n`);
process.stdout.write(
  `check-anon: ${hits.length === 0 ? "clean" : `${hits.length} hit(s)`}; ${counts.tracked} repository files, ${counts.evidence} other evidence files, ${bundleScanned ? `${counts.bundle} bundle files and ${counts.archived} files in ${counts.archives} archive(s)` : "no bundle"}; ${values.size} values (${short.length} shorter than ${SHORT})\n`,
);
if (!bundleScanned && !args.includes("--no-bundle")) {
  process.stdout.write("check-anon: the packaged bundle is missing; run `pnpm desktop:package` first\n");
  process.exitCode = 1;
}
if (hits.length > 0) process.exitCode = 1;
