import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { NATIVE } from "../src/renderer/amounts.js";
import { assetLabel, groupDigits, labelText } from "../src/renderer/figures.js";

// The desktop restyle to the b2privacy.org look: appearance only, checked
// against the commit the 0.1.1 release was built from.
const APP = join(new URL("..", import.meta.url).pathname);
const ROOT = join(APP, "..", "..");
const RENDERER = join(APP, "src", "renderer");
const FONTS = join(RENDERER, "public", "fonts");
const BASE = "e8ba9e1";
/** The restyle commits themselves: from the parent of the first to the last. */
const RESTYLE_FROM = "c5c1787^";
const RESTYLE_TO = "92949bf";

const read = (path: string) => readFileSync(path, "utf8");
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
const hasCommit = (rev: string) => {
  try {
    execFileSync("git", ["cat-file", "-e", `${rev}^{commit}`], { cwd: ROOT, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** The renderer's stylesheets: styles.css with its local imports, and the font sheet index.html links. */
function stylesheets(): Record<string, string> {
  const sheets: Record<string, string> = {};
  const visit = (path: string) => {
    if (sheets[path] !== undefined) return;
    const text = read(path);
    sheets[path] = text;
    for (const match of text.matchAll(/@import\s+(?:url\()?["']([^"']+)["']/g)) {
      if (match[1]!.startsWith(".")) visit(join(dirname(path), match[1]!));
    }
  };
  visit(join(RENDERER, "styles.css"));
  for (const match of read(join(RENDERER, "index.html")).matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)) {
    const href = match[1]!;
    if (href.startsWith("./fonts/")) visit(join(RENDERER, "public", href));
    else if (href.startsWith("./")) visit(join(RENDERER, href));
  }
  return sheets;
}

/** The custom properties set in `:root` blocks across the stylesheets. */
function rootTokens(): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const text of Object.values(stylesheets())) {
    for (const block of text.matchAll(/:root\s*\{([^}]*)\}/g)) {
      for (const declaration of block[1]!.matchAll(/(--[A-Za-z0-9-]+)\s*:\s*([^;]+);/g)) tokens.set(declaration[1]!, declaration[2]!.trim());
    }
  }
  return tokens;
}

const TOKENS: Record<string, string> = {
  "--bg": "#000000",
  "--surface": "#0d0d0d",
  "--raised": "#1c1c1c",
  "--line": "rgba(255,255,255,0.08)",
  "--line2": "rgba(255,255,255,0.14)",
  "--fg": "#ffffff",
  "--fg2": "rgba(255,255,255,0.78)",
  "--muted": "#8a8a8a",
  "--acc": "#ff3700",
  "--accSoft": "rgba(255,55,0,0.14)",
  "--accText": "#ff7a4d",
};

describe("restyle: the b2privacy.org look, appearance only", () => {
  it("1 · design tokens: every variable on the root, with exactly its value", () => {
    const tokens = rootTokens();
    const normal = (value: string | undefined) => value?.replace(/\s+/g, "").toLowerCase();
    for (const [name, value] of Object.entries(TOKENS)) expect(normal(tokens.get(name)), name).toBe(normal(value));
  });

  it("2 · fonts: bundled, Geist byte-identical to geist@1.9.2, each beside its OFL licence, loaded from relative local URLs", () => {
    const files = {
      "Geist-Variable.woff2": "3626eba547294501c8a4d662c7d9ea3b49734409a4c5a1ccf12fa86429b1687e",
      "GeistMono-Variable.woff2": "5d93ee62680bbec1abc5405c2658311f9396f6f9a821ef8551ec463887e600d4",
      "Geist-OFL.txt": "930853ee1daa68554d9e35c8a9175affb74f699fad9a5da6ee5ebe76379d9137",
      // Terminal Grotesque, the .otf from the author's own repository, unmodified (Reserved Font Name); its
      // licence is the font's own OFL text (name ID 13): the repository's LICENSE.md carries another font's
      // copyright line.
      "terminal-grotesque.otf": "737aef7fb2e3016a98af9aed50afcaa8b650ab0c9ce5395ce62744dfe248c1c9",
      "TerminalGrotesque-OFL.txt": "4738cdf00e30752140571a9df25ebc9bdf6f0fd12f99d5489c05798ed99c9be2",
    };
    for (const [file, hash] of Object.entries(files)) {
      expect(existsSync(join(FONTS, file)), file).toBe(true);
      expect(sha256(join(FONTS, file)), file).toBe(hash);
    }
    for (const licence of ["Geist-OFL.txt", "TerminalGrotesque-OFL.txt"]) expect(read(join(FONTS, licence)), licence).toMatch(/SIL Open Font License/);

    const faces: { sheet: string; family: string; url: string }[] = [];
    for (const [sheet, text] of Object.entries(stylesheets())) {
      for (const face of text.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
        const family = /font-family:\s*["']?([^"';]+)/.exec(face[1]!)?.[1] ?? "";
        const src = /src:\s*([^;]+);/.exec(face[1]!)?.[1] ?? "";
        const urls = [...src.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((match) => match[1]!);
        expect(urls.length, `${family}: a url() in src`).toBeGreaterThan(0);
        expect(src, `${family}: no local() or other source`).not.toMatch(/local\(/);
        for (const url of urls) faces.push({ sheet, family, url });
      }
    }
    expect(new Set(faces.map((face) => face.family))).toEqual(new Set(["Geist", "Geist Mono", "Terminal Grotesque"]));
    for (const face of faces) {
      expect(face.url, `${face.family}: a relative URL`).toMatch(/^\.\.?\//);
      const file = join(dirname(face.sheet), face.url);
      expect(existsSync(file), `${face.family}: ${relative(ROOT, file)} exists`).toBe(true);
      expect(dirname(file), `${face.family}: in the fonts folder`).toBe(FONTS);
    }
  });

  it("3 · no remote assets: no http(s) URL for a font, style or image, and none of the known font or site hosts", () => {
    const files = ["index.html", "renderer.ts", "amounts.ts", "figures.ts"].map((name) => join(RENDERER, name));
    const sources = [...files.map((file) => [file, read(file)] as const), ...Object.entries(stylesheets())];
    for (const [file, text] of sources) {
      const name = relative(ROOT, file);
      for (const host of ["fonts.googleapis.com", "fonts.gstatic.com", "framerusercontent.com"]) expect(text.includes(host), `${name}: ${host}`).toBe(false);
      expect(text, `${name}: url() to the network`).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
      expect(text, `${name}: @import from the network`).not.toMatch(/@import\s+(url\()?\s*["']?(https?:)?\/\//i);
      expect(text, `${name}: href or src to the network`).not.toMatch(/\b(href|src|srcset)\s*=\s*["'](https?:)?\/\//i);
      expect(text, `${name}: a font, style or image file on the network`).not.toMatch(/https?:\/\/[^\s"'`)]+\.(woff2?|ttf|otf|eot|css|png|jpe?g|gif|svg|webp|avif|ico)\b/i);
    }
  });

  it("4 · the Content-Security-Policy is byte-identical to the base commit's", () => {
    const meta = (html: string) => /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1];
    const header = (main: string) => /const CSP = ("[^"\n]*");/.exec(main)?.[1];
    const expectedMeta = hasCommit(BASE) ? meta(git("show", `${BASE}:apps/desktop/src/renderer/index.html`)) : "default-src 'self'";
    const expectedHeader = hasCommit(BASE) ? header(git("show", `${BASE}:apps/desktop/src/main/main.ts`)) : '"default-src \'self\'"';
    expect(expectedMeta).toBe("default-src 'self'");
    expect(meta(read(join(RENDERER, "index.html")))).toBe(expectedMeta);
    expect(header(read(join(APP, "src", "main", "main.ts")))).toBe(expectedHeader);
  });

  it("5 · logic untouched: the restyle commits change only styles, markup, font assets and tests", () => {
    if (!hasCommit(RESTYLE_FROM) || !hasCommit(RESTYLE_TO)) return;
    const changed = git("diff", "--name-only", RESTYLE_FROM, RESTYLE_TO).split("\n").filter(Boolean);
    const allowed = [
      /^apps\/desktop\/src\/renderer\/(index\.html|styles\.css|tokens\.css|renderer\.ts|figures\.ts)$/,
      /^apps\/desktop\/src\/renderer\/public\/fonts\/[^/]+\.(woff2|ttf|otf|txt|css)$/,
      /^apps\/desktop\/tests\/restyle\.test\.ts$/,
    ];
    expect(changed.filter((file) => !allowed.some((pattern) => pattern.test(file)))).toEqual([]);
    // The renderer script changes only in what it draws: no bridge call, event or parse is added or dropped.
    const calls = (text: string) => [...text.matchAll(/b2\.[a-zA-Z]+\(|parseUnits\(|addEventListener\("[a-z]+"/g)].map((match) => match[0]).sort();
    const renderer = (commit: string) => git("show", `${commit}:apps/desktop/src/renderer/renderer.ts`);
    expect(calls(renderer(RESTYLE_TO))).toEqual(calls(renderer(RESTYLE_FROM)));
  });

  it("6 · contrast: text tokens reach WCAG 4.5:1 on the page and on cards", () => {
    const tokens = rootTokens();
    type Rgba = [number, number, number, number];
    const parse = (value: string): Rgba => {
      const hex = /^#([0-9a-f]{6})$/i.exec(value);
      if (hex) return [0, 2, 4].map((at) => parseInt(hex[1]!.slice(at, at + 2), 16)).concat(1) as Rgba;
      const rgba = /^rgba?\(([^)]+)\)$/i.exec(value.replace(/\s+/g, ""));
      if (!rgba) throw new Error(`not a colour: ${value}`);
      const [r, g, b, a = "1"] = rgba[1]!.split(",");
      return [Number(r), Number(g), Number(b), Number(a)];
    };
    const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((at) => top[at]! * top[3] + under[at]! * (1 - top[3])).concat(1) as Rgba;
    const luminance = ([r, g, b]: Rgba) => {
      const channel = (value: number) => {
        const s = value / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const ratio = (a: Rgba, b: Rgba) => {
      const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (light! + 0.05) / (dark! + 0.05);
    };
    for (const ground of ["--bg", "--surface"]) {
      const under = parse(tokens.get(ground)!);
      for (const text of ["--fg", "--fg2", "--muted", "--accText"]) {
        const value = ratio(over(parse(tokens.get(text)!), under), under);
        expect(value, `${text} on ${ground}: ${value.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("restyle: how balances read", () => {
  it("7 · display formatter: thousands separators, every digit kept", () => {
    expect(groupDigits("40000")).toBe("40,000");
    expect(groupDigits("0.15")).toBe("0.15");
    expect(groupDigits("1234567.891")).toBe("1,234,567.891");
    expect(groupDigits("0")).toBe("0");
  });

  it("8 · an asset without a symbol reads \"Token\" and its short mint, never the bare mint", () => {
    const mint = "5Q81aempCCW69Cg4rJ1DAA7U1e35MEX7JXfQk2ERLdtd";
    const label = assetLabel(mint, [NATIVE]);
    expect(labelText(label)).toBe("Token 5Q81…Ldtd");
    expect(JSON.stringify(label)).not.toContain(mint);
    expect(labelText(assetLabel("SOL", [NATIVE]))).toBe("SOL");
    expect(labelText(assetLabel(mint, [NATIVE, { asset: mint, symbol: "TEST", decimals: 6 }]))).toBe("TEST");
  });
});
