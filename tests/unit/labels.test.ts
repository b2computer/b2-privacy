import { describe, expect, it } from "vitest";
import { branded, collectLabels, labelsIn } from "../helpers/labels.js";

const ROOT = new URL("../..", import.meta.url).pathname;

describe("brand-neutral cryptography", () => {
  it("finds a brand name planted in a circuit constant, a byte string or a derivation label", () => {
    const planted = [
      ...labelsIn("lib.rs", "pub const TAG_X: u64 = 0x7768_6f63_6c61_696d;\nlet seeds = [b\"b2vault\"];"),
      ...labelsIn("keys.ts", 'const KEY = new TextEncoder().encode("b2/vault/secret/v1");'),
    ];
    expect(branded(planted).map((label) => label.kind)).toEqual(["u64 constant", "byte string", "derivation label"]);
    const clean = [
      ...labelsIn("lib.rs", "pub const TAG_CLAIM: u64 = 0x766c_7463_6c61_696d;\nconst SEED: &[u8] = b\"vault\";"),
      ...labelsIn("keys.ts", 'const KEY = new TextEncoder().encode("vault/secret/v1");'),
    ];
    expect(clean.map((label) => label.text)).toEqual(["vltclaim", "vault", "vault/secret/v1"]);
    expect(branded(clean)).toEqual([]);
  });

  it("no circuit constant or derivation label in the repository names a brand", async () => {
    const labels = await collectLabels(ROOT);
    expect(labels.map((label) => label.text)).toEqual(expect.arrayContaining(["vltclaim", "vault", "vault/secret/v1"]));
    expect(branded(labels)).toEqual([]);
  });
});
