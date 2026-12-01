// The public-release rules of scripts/check-anon.ts: categories of private data
// that must not appear in this repository's own text, and the public values each
// category allows. Every rule returns the line and the category, never the value.

export type PublicRule =
  | "ip-address"
  | "hostname"
  | "keyed-url"
  | "private-key"
  | "seed-phrase"
  | "key-path"
  | "solana-address"
  | "solana-signature"
  | "company"
  | "phone"
  | "postal-address"
  | "handle"
  | "image-metadata";

export interface RuleHit {
  readonly line: number;
  readonly rule: PublicRule;
}

/** Solana values allowed anywhere, by what they are. */
export const SOLANA_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  /** The B2 programs and SPR accounts named in the release rules. */
  release: [
    "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor",
    "E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6",
    "FMRtDzwzMd6ESNbg4eJdi1FtG1EVqJcQRPpPdjSYNC9H",
    "H1i7Fpy9LydKCLScP9YYwUfpnfa6Cxf7Z4Dzpfrc5U22",
    "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
  ],
  /** Solana's own programs and mints, as published by Solana and the SPL. */
  wellKnown: [
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  ],
  /** Program IDs a receiving wallet may not be (apps/web/src/send-privately-copy.ts). */
  knownPrograms: [
    "11111111111111111111111111111111",
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    "BPFLoaderUpgradeab1e11111111111111111111111",
    "ComputeBudget111111111111111111111111111111",
    "Config1111111111111111111111111111111111111",
    "Ed25519SigVerify111111111111111111111111111",
    "KeccakSecp256k11111111111111111111111111111",
    "Stake11111111111111111111111111111111111111",
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    "Vote111111111111111111111111111111111111111",
    "regy3WAeRXMYuMYxr5iK3Bf9Arr3PcxGxyzAddbiqDQ",
    "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
  ],
  /** Constants the vault program and its tooling are built with: PDAs, localnet IDs, SPR registry, Squads. */
  programConstants: [
    "2ehy1rrRKT3KEVNN6pLmHeiUedwazPZezXXhwaLjCt5G",
    "6XnFPBm5htqd7TcxZ6MPV58JEVg7vnLpzfwWZDAunWyE",
    "777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor",
    "793brjEpE1QmwpK9FxuxNfVdNEzmEdii4ao7FBZ12TPE",
    "B2jzvP9AXmgZENoWgAmEZpQKSN3C8AMjN2McqA6xNo8h",
    "C8tUdWUiNndeiu6U2DMdsy2mey9mBzuSbhJjqWTA8xYx",
    "DyaKpD8T51VvbxVjNEQQBf8oBvGKByk29J4YvrDeatKM",
    "E8bEh76PeW959PQTa27YkzZhhkPcgBJwegY6QW43zmz6",
    "FMRtDzwzMd6ESNbg4eJdi1FtG1EVqJcQRPpPdjSYNC9H",
    "H1i7Fpy9LydKCLScP9YYwUfpnfa6Cxf7Z4Dzpfrc5U22",
    "SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG",
    "ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW",
    "xTmnX1SFtLCM4a64PosQM1kwbJfEMuhPjUTTUCKrt1f",
  ],
  /** Genesis hashes and the USDC mint. */
  network: [
    "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  ],
  /** The SPR SDK's SOL interface and CPI authority (@heliuslabs/spr/interface). */
  sprSdk: [
    "CaM8DbtJ2mSecgaHYo9xeT7VSKq7AnaqEUm5p7e5LW4a",
    "CiNmas621VuyofiDSrEPfTXHKrdZuB6jMKECyNiMpLXE",
  ],
  /** Addresses derived from the public BIP39 test mnemonic (tests/unit/keys.test.ts). */
  publicVectors: [
    "2EUrWmf5xMmWER9BtDbXbGbZjoL7R3eTDMXYR6H6cKPj",
    "7WktogJEd2wQ9eH2oWusmcoFTgeYi6rS632UviTBJ2jm",
    "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk",
    "Hh8QwFUA6MtVu1qAoq12ucvFHNwCcVTV7hpWjeY1Hztb",
  ],
};
const SOLANA_ALLOWED = new Set(Object.values(SOLANA_ALLOWLIST).flat());

/** Hosts of third parties and of the project's public site; placeholders are handled by `isPlaceholderHost`. */
export const PUBLIC_HOSTS: ReadonlySet<string> = new Set([
  "app.b2privacy.org",
  "b2privacy.org",
  "api.mainnet-beta.solana.com",
  "api.devnet.solana.com",
  "api.testnet.solana.com",
  "github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "img.shields.io",
  "release.anza.xyz",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "registry.npmjs.org",
  "www.npmjs.com",
  "nodejs.org",
  "www.w3.org",
  "www.apache.org",
  "scripts.sil.org",
  "openfontlicense.org",
  "spdx.org",
  "opensource.org",
  "docs.solana.com",
  "solana.com",
  "d3gbdb0egjwcw9.cloudfront.net",
]);

/** Owners on code and social hosts that are public projects. */
export const PUBLIC_OWNERS: ReadonlySet<string> = new Set(["b2computer", "helius-labs", "gitleaks", "wasm-bindgen", "anza-xyz", "solana-labs", "solana-program", "solana-foundation", "lightprotocol", "squads-protocol", "actions", "dependabot", "electron", "vercel", "nodejs", "rust-lang", "pnpm"]);

/** Seed phrases published as test vectors (BIP39 reference vectors). */
const PUBLIC_PHRASES = new Set([
  [...Array<string>(11).fill("abandon"), "about"],
  [...Array<string>(23).fill("abandon"), "art"],
  [...Array<string>(11).fill("zoo"), "wrong"],
  [...Array<string>(23).fill("zoo"), "vote"],
  "legal winner thank year wave sausage worth useful legal winner thank yellow".split(" "),
  "letter advice cage absurd amount doctor acoustic avoid letter advice cage above".split(" "),
  "ozone drill grab fiber curtain grace pudding thank cruise elder eight picnic".split(" "),
].map((words) => words.join(" ")));

// Cloud services whose subdomains name an account or a project.
const CLOUD = ["workers.dev", "pages.dev", "r2.dev", "r2.cloudflarestorage.com", "cloudfront.net", "amazonaws.com", "vercel.app", "netlify.app", "herokuapp.com", "fly.dev", "onrender.com", "railway.app", "azurewebsites.net", "appspot.com", "firebaseapp.com", "firebaseio.com", "web.app", "supabase.co", "ngrok.io", "ngrok-free.app", "ngrok.app", "github.io", "run.app", "digitaloceanspaces.com", "trycloudflare.com"];
// RPC providers whose URLs carry an account key.
const RPC_PROVIDERS = ["helius-rpc.com", "helius.xyz", "quiknode.pro", "alchemy.com", "ankr.com", "rpcpool.com", "syndica.io", "chainstack.com", "extrnode.com", "getblock.io", "shyft.to", "triton.one"];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const suffixes = (list: readonly string[]) => list.map(escape).join("|");
const CLOUD_HOST = new RegExp(`(?<![A-Za-z0-9.-])(?:[A-Za-z0-9-]+\\.)+(?:${suffixes(CLOUD)})(?![A-Za-z0-9-])`, "gi");
const RPC_HOST = new RegExp(`(?<![A-Za-z0-9-])(?:[A-Za-z0-9-]+\\.)*(?:${suffixes(RPC_PROVIDERS)})(?![A-Za-z0-9-])`, "gi");
const URL_HOST = /\b(?:https?|wss?|ftp|ssh|git\+ssh):\/\/(?:[^\s/@"'`<>]+@)?(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9.-]*)([^\s"'`<>)\]]*)/g;
const SCP_HOST = /\b[A-Za-z0-9._-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*):(?!\/\/)[A-Za-z0-9._~-]/g;
const KEY_PARAM = /[?&](?:api[-_]?key|apikey|key|token|access[-_]?token|auth|secret|password|sig)=[^&\s"'`]+/i;
const IPV4 = /(?<!\d|\d\.)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/g;
const IPV6 = /(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{1,4}:){2,7}(?::|[0-9A-Fa-f]{1,4})(?:(?::[0-9A-Fa-f]{1,4}){0,6})(?![0-9A-Fa-f:])/g;
const PEM = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const KEYPAIR_ARRAY = /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g;
const NAMED_SECRET = /(?:secret|private)[_-]?key["'`]?\s*[:=]\s*["'`]?[0-9a-fA-F]{64}(?![0-9a-fA-F])/i;
const KEY_PATH = /~\/\.config\/solana|\.config\/solana\/|~\/\.ssh\/|(?<![\w.-])id\.json(?![\w-])|(?<![\w<-])[\w.-]*keypair[\w.-]*\.json(?![\w>-])|(?<![\w-])[\w.-]+\.pem(?![\w-])|(?<![\w-])id_(?:rsa|dsa|ecdsa|ed25519)(?![\w-])/i;
const BASE58 = /(?<![A-Za-z0-9+/=_])[1-9A-HJ-NP-Za-km-z]{32,88}(?![A-Za-z0-9+/=_])/g;
const COMPANY = /\b[A-Z][A-Za-z0-9&'-]*(?: [A-Z][A-Za-z0-9&'-]*)*,? (?:Inc|LLC|L\.L\.C|Ltd|GmbH|Corp|Corporation|Pty|S\.A|B\.V|SARL|S\.r\.l|PLC|LLP)\b/;
const PHONE = /(?<![\w+])\+\d{1,3}[ .-]?\(?\d{1,4}\)?(?:[ .-]?\d{2,4}){2,4}(?![\w])|\(\d{3}\) ?\d{3}-\d{4}\b|(?<![\w-])\d{3}-\d{3}-\d{4}(?![\w-])/;
const POSTAL = /\b\d{1,5} (?:[A-Z][a-z]+ ){1,3}(?:Street|St\.|Avenue|Ave\.|Road|Rd\.|Boulevard|Blvd\.?|Lane|Drive|Court|Place|Square|Strasse|Straße)(?![A-Za-z])|\b(?:Suite|Apt\.?|P\.?\s?O\.? Box) \d+\b/;
const SOCIAL = /\b(?:github\.com|gitlab\.com|twitter\.com|x\.com|t\.me|discord\.gg|instagram\.com|facebook\.com|youtube\.com\/@?|linkedin\.com\/in|npmjs\.com\/~)\/@?([A-Za-z0-9_.-]+)/gi;
const MENTION = /(?<=^|[\s(])@([A-Za-z0-9](?:[A-Za-z0-9_-]{0,38}))(?![\w@./-])/g;
const AT_WORDS = new Set(["param", "returns", "return", "throws", "type", "typedef", "deprecated", "internal", "example", "see", "link", "default", "property", "template", "jsxImportSource", "media", "font", "import", "keyframes", "supports", "layer", "tailwind", "apply", "charset", "page", "container", "property", "license", "preserve", "vitest", "next", "latest", "beta", "alpha", "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "font-face", "font-feature-values", "counter-style", "namespace", "ARGV", "ts-expect-error", "ts-ignore", "ts-nocheck", "vite-ignore", "__PURE__", "noinline"]);

/** A host made up for tests and examples, or this machine. */
export function isPlaceholderHost(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  return (
    name === "localhost" ||
    /\.(?:invalid|example|test|localhost)$/.test(name) ||
    /^(?:invalid|example|test)$/.test(name) ||
    /(?:^|\.)example\.(?:com|net|org)$/.test(name) ||
    isAllowedIp(name)
  );
}

export function isAllowedIp(text: string): boolean {
  const parts = text.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  return text === "127.0.0.1" || text === "0.0.0.0" || /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(text);
}

function allowedHost(host: string): boolean {
  const name = host.toLowerCase();
  if (!name.includes(".") || isPlaceholderHost(name) || PUBLIC_HOSTS.has(name)) return true;
  return /^\d+(?:\.\d+)*$/.test(name);
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** The number of bytes a base58 string decodes to. */
export function base58Length(text: string): number {
  let value = 0n;
  for (const char of text) value = value * 58n + BigInt(BASE58_ALPHABET.indexOf(char));
  const zeros = text.length - text.replace(/^1+/, "").length;
  return zeros + (value === 0n ? 0 : Math.ceil(value.toString(16).length / 2));
}

/** A Solana value the rules allow: listed, a placeholder made of runs of 1, or all digits. */
export function allowedSolanaValue(value: string): boolean {
  return SOLANA_ALLOWED.has(value) || /1{6,}/.test(value) || /^\d+$/.test(value);
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at >= 0 && at < offset; at = text.indexOf("\n", at + 1)) line++;
  return line;
}

export interface TextOptions {
  /** The BIP39 English word list. */
  readonly bip39: ReadonlySet<string>;
  /** Licence and notice texts: credits there are not checked for names, companies and addresses. */
  readonly licence?: boolean;
}

/** Every rule on a text file of this repository. */
export function scanPublicText(text: string, options: TextOptions): RuleHit[] {
  const hits: RuleHit[] = [];
  const add = (line: number, rule: PublicRule) => {
    if (!hits.some((hit) => hit.line === line && hit.rule === rule)) hits.push({ line, rule });
  };
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const at = index + 1;
    for (const match of line.matchAll(IPV4)) {
      if (match.slice(1).every((part) => Number(part) <= 255) && !isAllowedIp(match[0])) add(at, "ip-address");
    }
    for (const match of line.matchAll(IPV6)) {
      const value = match[0].toLowerCase();
      if ((value.match(/:/g) ?? []).length >= 3 && /[0-9a-f]{3}/.test(value) && !value.startsWith("2001:db8:") && value !== "::1") add(at, "ip-address");
    }
    for (const match of line.matchAll(URL_HOST)) {
      const host = match[1]!.replace(/^\[|\]$/g, "");
      if (!allowedHost(host)) add(at, "hostname");
      if (KEY_PARAM.test(match[2] ?? "") && !isPlaceholderHost(host)) add(at, "keyed-url");
    }
    for (const match of line.matchAll(SCP_HOST)) if (!allowedHost(match[1]!)) add(at, "hostname");
    for (const match of line.matchAll(CLOUD_HOST)) if (!PUBLIC_HOSTS.has(match[0].toLowerCase())) add(at, "hostname");
    if (RPC_HOST.test(line)) add(at, "keyed-url");
    RPC_HOST.lastIndex = 0;
    if (PEM.test(line) || NAMED_SECRET.test(line)) add(at, "private-key");
    if (KEY_PATH.test(line)) add(at, "key-path");
    for (const match of line.matchAll(BASE58)) {
      const value = match[0];
      if (allowedSolanaValue(value)) continue;
      const bytes = base58Length(value);
      if (bytes === 32) add(at, "solana-address");
      else if (bytes === 64) add(at, "solana-signature");
    }
    for (const match of line.matchAll(SOCIAL)) {
      const owner = match[1]!.toLowerCase();
      if (!PUBLIC_OWNERS.has(owner) && !isPlaceholderHost(owner)) add(at, "handle");
    }
    if (!options.licence) {
      if (COMPANY.test(line)) add(at, "company");
      if (PHONE.test(line)) add(at, "phone");
      if (POSTAL.test(line)) add(at, "postal-address");
      for (const match of line.matchAll(MENTION)) if (!AT_WORDS.has(match[1]!) && !PUBLIC_OWNERS.has(match[1]!.toLowerCase())) add(at, "handle");
    }
  });
  for (const match of text.matchAll(KEYPAIR_ARRAY)) {
    const numbers = match[0].slice(1, -1).split(",").map((part) => Number(part.trim()));
    if (numbers.every((number) => number <= 255)) add(lineAt(text, match.index ?? 0), "private-key");
  }
  for (const phrase of seedPhrases(text, options.bip39)) add(lineAt(text, phrase.offset), "seed-phrase");
  return hits.sort((a, b) => a.line - b.line);
}

/** Runs of 12 or more BIP39 words in a row, other than the published test vectors. */
function seedPhrases(text: string, bip39: ReadonlySet<string>): { offset: number }[] {
  const out: { offset: number }[] = [];
  let run: { word: string; offset: number }[] = [];
  const flush = () => {
    if (run.length >= 12 && !PUBLIC_PHRASES.has(run.map((entry) => entry.word).join(" "))) out.push({ offset: run[0]!.offset });
    run = [];
  };
  for (const match of text.matchAll(/[A-Za-z]+|[^A-Za-z]+/g)) {
    const token = match[0];
    if (/^[A-Za-z]+$/.test(token)) {
      if (bip39.has(token)) run.push({ word: token, offset: match.index ?? 0 });
      else flush();
    } else if (!/^[\s,"'`]+$/.test(token)) flush();
  }
  flush();
  return out;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];
const PNG_METADATA = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);

/** Whether an image carries metadata: PNG text, time or Exif chunks; JPEG Exif, XMP or IPTC segments; GIF comments; WebP EXIF or XMP; SVG metadata, editor attributes or comments. */
export function imageHasMetadata(name: string, bytes: Uint8Array): boolean {
  const lower = name.toLowerCase();
  if (lower.endsWith(".svg")) {
    const text = Buffer.from(bytes).toString("utf8");
    return /<metadata\b|<!--|\b(?:inkscape|sodipodi|sketch|figma|illustrator|xmlns:(?:dc|cc|rdf|xmp))\b/i.test(text);
  }
  if (PNG_SIGNATURE.every((byte, at) => bytes[at] === byte)) {
    const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 8; at + 8 <= view.length; ) {
      const length = view.readUInt32BE(at);
      if (PNG_METADATA.has(view.toString("latin1", at + 4, at + 8))) return true;
      at += 12 + length;
    }
    return false;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff; ) {
      const marker = bytes[at + 1]!;
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0xe1 || marker === 0xed || marker === 0xfe) return true;
      at += 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
    }
    return false;
  }
  const head = Buffer.from(bytes.subarray(0, 16)).toString("latin1");
  if (head.startsWith("GIF8")) return Buffer.from(bytes).includes(Buffer.from([0x21, 0xfe]));
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return /EXIF|XMP /.test(Buffer.from(bytes).toString("latin1"));
  return false;
}

export const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg|ico|icns|tiff?|bmp|heic|avif)$/i;
/** Licence, notice and credit texts, whose names and addresses are credits. */
export const LICENCE_FILE = /(?:^|\/)(?:LICEN[CS]E|COPYING|NOTICE|AUTHORS|OFL)[^/]*$/i;
