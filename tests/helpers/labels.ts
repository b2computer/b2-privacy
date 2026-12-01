import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

/** No circuit constant or derivation label may contain one of these. */
export const BRAND_NAMES: readonly string[] = ["b2", "who", "50x"];

export interface Label {
  readonly file: string;
  readonly line: number;
  readonly kind: "u64 constant" | "byte string" | "derivation label";
  readonly text: string;
}

async function files(dir: string, extension: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path, extension)));
    else if (entry.name.endsWith(extension)) out.push(path);
  }
  return out;
}

/** The printable ASCII an 8-byte constant spells, if it spells any. */
function ascii(hex: string): string | undefined {
  const value = BigInt(`0x${hex.replaceAll("_", "")}`);
  if (value === 0n || value >= 1n << 64n) return undefined;
  const bytes = Buffer.from(value.toString(16).padStart(16, "0"), "hex");
  const text = bytes.subarray(bytes.findIndex((byte) => byte !== 0));
  return text.every((byte) => byte >= 0x20 && byte < 0x7f) && text.length >= 3 ? text.toString("latin1") : undefined;
}

/** Labels in one source text: ASCII u64 constants and byte strings (Rust), encoded labels (TypeScript). */
export function labelsIn(file: string, source: string): Label[] {
  const labels: Label[] = [];
  source.split("\n").forEach((text, index) => {
    const line = index + 1;
    if (file.endsWith(".rs")) {
      for (const match of text.matchAll(/const\s+\w+\s*:\s*u64\s*=\s*0x([0-9a-fA-F_]+)/g)) {
        const decoded = ascii(match[1]!);
        if (decoded !== undefined) labels.push({ file, line, kind: "u64 constant", text: decoded });
      }
      for (const match of text.matchAll(/b"([^"]*)"/g)) labels.push({ file, line, kind: "byte string", text: match[1]! });
    } else {
      for (const match of text.matchAll(/\.encode\(\s*"([^"]*)"\s*\)/g)) labels.push({ file, line, kind: "derivation label", text: match[1]! });
      for (const match of text.matchAll(/const\s+\w*(?:LABEL|TAG|DOMAIN)\w*\s*=\s*"([^"]*)"/g)) labels.push({ file, line, kind: "derivation label", text: match[1]! });
    }
  });
  return labels;
}

/** Every circuit constant and derivation label in the program's and the helper's sources and b2-core. */
export async function collectLabels(root: string): Promise<Label[]> {
  const sources = [
    ...(await files(join(root, "programs", "vault", "program", "src"), ".rs")).filter((path) => !path.includes(`${join("src", "verifier")}`)),
    ...(await files(join(root, "programs", "vault", "prover", "src"), ".rs")),
    ...(await files(join(root, "packages", "core", "src"), ".ts")),
  ];
  const labels: Label[] = [];
  for (const path of sources) labels.push(...labelsIn(relative(root, path), await readFile(path, "utf8")));
  return labels;
}

export function branded(labels: readonly Label[]): Label[] {
  return labels.filter((label) => BRAND_NAMES.some((brand) => label.text.toLowerCase().includes(brand)));
}
