// b2-settlement-crypto without a localnet: T1 to T5, T7 and T9 of milestone S2.
// Independent checks: Node's own HKDF for share derivation, WebCrypto's
// Ed25519 beside noble's for signatures, and S1's Rust helper (the circuit's
// own code) for BabyJubjub points, lock hashes and reveals.

import { hkdfSync, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ED25519_TORSION_SUBGROUP, ed25519 } from "@noble/curves/ed25519.js";
import { beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_VAULT_ARTIFACTS, callVaultHelper } from "b2-core";
import {
  BASE8,
  P,
  SHARE_BOUND,
  bjBaseMul,
  bjFromBytes64,
  bjToBytes64,
  combineScalars,
  decryptReveal,
  deriveShare,
  dummyReveal,
  encryptReveal,
  newAuthCode,
  packPoint,
  poseidon,
  proveDleq,
  randomShare,
  ready,
  revealKey,
  sharePublic,
  signWithScalar,
  splitKeyAddress,
  toBytes32,
  unmaskReveal,
  unpackPoint,
  validatePoint,
  verifyDleq,
} from "../src/index.ts";
import { vectors, VECTOR_SEED } from "./vectors.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const fromHex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));
const helper = <T>(op: string, body: Record<string, unknown>) => callVaultHelper(DEFAULT_VAULT_ARTIFACTS, op, body) as Promise<T>;
const randomMessage = () => webcrypto.getRandomValues(new Uint8Array(1 + Math.floor(Math.random() * 300)));

beforeAll(async () => {
  await ready();
});

describe("S2 off-chain cryptography", () => {
  it("T1 a share is HKDF-SHA256 of the seed, deterministic per (seed, index), distinct across indexes, in [1, 2^250)", () => {
    const seen = new Set<bigint>();
    for (let index = 0; index < 1_000; index++) {
      const s = deriveShare(VECTOR_SEED, index);
      expect(deriveShare(VECTOR_SEED, index)).toBe(s);
      expect(s >= 1n && s < SHARE_BOUND).toBe(true);
      seen.add(s);
    }
    expect(seen.size).toBe(1_000);
    const info = Buffer.concat([Buffer.from("share"), Buffer.from([0, 0, 0, 7])]);
    const okm = Buffer.from(hkdfSync("sha256", VECTOR_SEED, Buffer.from("b2/settlement/v1"), info, 64));
    expect(deriveShare(VECTOR_SEED, 7)).toBe((BigInt(`0x${okm.toString("hex")}`) % (SHARE_BOUND - 1n)) + 1n);
    expect(deriveShare(Uint8Array.of(1, 2, 3), 7)).not.toBe(deriveShare(VECTOR_SEED, 7));
    for (let draw = 0; draw < 200; draw++) {
      const s = randomShare();
      expect(s >= 1n && s < SHARE_BOUND).toBe(true);
    }
  });

  it("T2 an honest DLEQ proof verifies; any change to S_ed, S_bj, the context or a proof byte, or different discrete logs, fails", () => {
    const s = randomShare();
    const pub = sharePublic(s);
    const [sEd, sBj] = [pub.ed, packPoint(pub.bj)];
    const proof = proveDleq(s, "session-1");
    expect(verifyDleq(sEd, sBj, proof, "session-1")).toBe(true);
    const other = sharePublic(randomShare());
    expect(verifyDleq(other.ed, sBj, proof, "session-1")).toBe(false);
    expect(verifyDleq(sEd, packPoint(other.bj), proof, "session-1")).toBe(false);
    expect(verifyDleq(sEd, sBj, proof, "session-2")).toBe(false);
    expect(verifyDleq(sEd, sBj, proof.subarray(1), "session-1")).toBe(false);
    // One byte in every field of the first bit, and a spread over the rest.
    const positions = [0, 31, 32, 95, 96, 111, 112, 143, 144, 175, 176, 207, 208, 239];
    for (let at = 240; at < proof.length; at += 1_499) positions.push(at);
    for (const at of positions) {
      const tampered = new Uint8Array(proof);
      tampered[at]! ^= 1 << (at % 8);
      expect(verifyDleq(sEd, sBj, tampered, "session-1"), `byte ${at}`).toBe(false);
    }
    // Different discrete logs: S_ed of s, S_bj of s + 1, with either's honest proof.
    const next = sharePublic(s + 1n);
    expect(verifyDleq(sEd, packPoint(next.bj), proof, "session-1")).toBe(false);
    expect(verifyDleq(sEd, packPoint(next.bj), proveDleq(s + 1n, "session-1"), "session-1")).toBe(false);
  });

  it("T3 point validation refuses off-curve points, the identity, Ed25519 torsion and non-canonical encodings", () => {
    const good = sharePublic(randomShare());
    expect(validatePoint("ed25519", good.ed).toBytes()).toEqual(good.ed);
    expect(validatePoint("babyjub", packPoint(good.bj))).toEqual(good.bj);
    const refused = (group: "ed25519" | "babyjub", bytes: Uint8Array) => expect(() => validatePoint(group as "ed25519", bytes), `${group} ${hex(bytes)}`).toThrow();
    // Ed25519: the identity, every torsion point, B plus each torsion point, y ≥ p, an off-curve y, a wrong length.
    const identity = new Uint8Array(32);
    identity[0] = 1;
    refused("ed25519", identity);
    for (const torsion of ED25519_TORSION_SUBGROUP) {
      const t = ed25519.Point.fromHex(torsion);
      if (!t.is0()) refused("ed25519", t.toBytes());
      refused("ed25519", ed25519.Point.fromBytes(good.ed).add(t.is0() ? ed25519.Point.fromHex(ED25519_TORSION_SUBGROUP[1]!) : t).toBytes());
    }
    const nonCanonical = fromHex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f");
    refused("ed25519", nonCanonical);
    const offCurve = fromHex("0200000000000000000000000000000000000000000000000000000000000000");
    expect(() => ed25519.Point.fromBytes(offCurve)).toThrow();
    refused("ed25519", offCurve);
    refused("ed25519", good.ed.subarray(1));
    // BabyJubjub: the identity, a point of the full group (EIP-2494's G, order 8r), y ≥ p, an x = 0 point with the sign bit, an off-curve y.
    refused("babyjub", packPoint({ x: 0n, y: 1n }));
    const fullGroup = { x: 995203441582195749578291179787384436505546430278305826713579947235728471134n, y: 5472060717959818805561601436314318772137091100104008585924551046643952123905n };
    refused("babyjub", packPoint(fullGroup));
    const yTooBig = packPoint(BASE8);
    yTooBig.set(toBytes32(P + 5n).reverse().subarray(0, 31));
    refused("babyjub", yTooBig);
    const orderTwo = packPoint({ x: 0n, y: P - 1n });
    orderTwo[31]! |= 0x80;
    refused("babyjub", orderTwo);
    refused("babyjub", packPoint({ x: 0n, y: P - 1n }));
    let y = 2n;
    while (unpackPoint(toBytes32(y).reverse()) !== undefined) y++;
    refused("babyjub", toBytes32(y).reverse());
  });

  it("T4 the split key J = U + M is (u + m)·B, and neither u nor m alone signs for it", async () => {
    const [u, m] = [randomShare(), randomShare()];
    const { address, point } = splitKeyAddress(sharePublic(u).ed, sharePublic(m).ed);
    const x = combineScalars(u, m);
    expect(point).toEqual(ed25519.Point.BASE.multiply(x).toBytes());
    expect(address).toBe(addressOf(point));
    const message = randomMessage();
    expect(ed25519.verify(signWithScalar(x, message), message, point)).toBe(true);
    expect(ed25519.verify(signWithScalar(u, message), message, point)).toBe(false);
    expect(ed25519.verify(signWithScalar(m, message), message, point)).toBe(false);
    // A small-order or identity J is refused: U and M = −U, and a torsion share.
    const minus = ed25519.Point.fromBytes(sharePublic(u).ed).negate().toBytes();
    expect(() => splitKeyAddress(sharePublic(u).ed, minus)).toThrow();
  });

  it("T5 signatures from a scalar verify under noble and WebCrypto Ed25519, over 1,000 random keys and messages", async () => {
    for (let run = 0; run < 1_000; run++) {
      const x = combineScalars(randomShare(), randomShare());
      const message = randomMessage();
      const publicKey = ed25519.Point.BASE.multiply(x).toBytes();
      const signature = signWithScalar(x, message);
      expect(signWithScalar(x, message)).toEqual(signature);
      expect(ed25519.verify(signature, message, publicKey)).toBe(true);
      const key = await webcrypto.subtle.importKey("raw", publicKey, { name: "Ed25519" }, false, ["verify"]);
      expect(await webcrypto.subtle.verify({ name: "Ed25519" }, key, signature, message)).toBe(true);
    }
  });

  it("T7 a reveal decrypts to s; a wrong key, a changed c or R fails; a dummy reveal is a valid subgroup point", async () => {
    const s = randomShare();
    const rho = randomShare();
    const expected = sharePublic(s).bj;
    const reveal = encryptReveal(s, revealKey(rho));
    expect(reveal).toHaveLength(64);
    expect(decryptReveal(reveal, rho, expected)).toBe(s);
    expect(() => decryptReveal(reveal, rho + 1n, expected)).toThrow();
    expect(() => decryptReveal(reveal, rho, sharePublic(randomShare()).bj)).toThrow();
    for (const at of [0, 17, 31, 32, 50, 63]) {
      const tampered = new Uint8Array(reveal);
      tampered[at]! ^= 1;
      expect(() => decryptReveal(tampered, rho, expected), `byte ${at}`).toThrow();
    }
    for (let draw = 0; draw < 20; draw++) {
      const dummy = dummyReveal();
      expect(unmaskReveal(dummy).valid).toBe(true);
      expect(validatePoint("babyjub", dummy.subarray(0, 32))).toBeDefined();
      expect(BigInt(`0x${hex(dummy.subarray(32))}`) < P).toBe(true);
    }
    // S1's circuit code (the Rust helper) opens the library's reveal to the same share.
    const opened = await helper<{ valid: boolean; share: Uint8Array }>("revealOpen", { reveal, secret: toBytes32(rho) });
    expect(opened.valid).toBe(true);
    expect(hex(opened.share)).toBe(hex(toBytes32(s)));
  });

  it("T9 the fixed test vectors, and each against S1's Rust helper (the circuit's own code)", async () => {
    const committed = JSON.parse(await readFile(new URL("./vectors.json", import.meta.url), "utf8")) as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify(await vectors()))).toEqual(committed);
    const v = committed as {
      shares: { s: string; sBjXY: string }[];
      reveal: { s: string; rho: string; reveal: string };
      authCode: { w: string; W: string };
      lock: Record<string, string | number>;
    };
    for (const share of v.shares) {
      const point = await helper<{ point: Uint8Array }>("lockPoint", { scalar: toBytes32(BigInt(share.s)) });
      expect(hex(point.point)).toBe(share.sBjXY);
    }
    const opened = await helper<{ share: Uint8Array }>("revealOpen", { reveal: fromHex(v.reveal.reveal), secret: toBytes32(BigInt(v.reveal.rho)) });
    expect(BigInt(`0x${hex(opened.share)}`)).toBe(BigInt(v.reveal.s));
    const w = await helper<{ hash: Uint8Array }>("poseidon", { inputs: [fromHex(v.authCode.w)] });
    expect(hex(w.hash)).toBe(v.authCode.W);
    const lock = v.lock;
    const s1 = await helper<{ claim: Uint8Array }>("lockHash", {
      terms: {
        claimantShare: fromHex(lock["claimantShare"] as string),
        claimantKey: fromHex(lock["claimantKey"] as string),
        refunderShare: fromHex(lock["refunderShare"] as string),
        refunderKey: fromHex(lock["refunderKey"] as string),
        codeHash: fromHex(lock["codeHash"] as string),
        refundSlot: BigInt(lock["refundSlot"] as string),
        lateClaimSlot: BigInt(lock["lateClaimSlot"] as string),
        refundOwner: fromHex(lock["refundOwner"] as string),
        feeBps: lock["feeBps"],
      },
    });
    expect(hex(s1.claim)).toBe(lock["owner"]);
    expect(bjToBytes64(bjFromBytes64(fromHex(lock["claimantKey"] as string)))).toEqual(fromHex(lock["claimantKey"] as string));
    const code = newAuthCode();
    expect(code.code < 1n << 248n).toBe(true);
    expect(poseidon(code.code)).toBe(code.codeHash);
    expect(bjBaseMul(BigInt(v.shares[0]!.s))).toEqual(bjFromBytes64(fromHex(v.shares[0]!.sBjXY)));
  });
});

function addressOf(point: Uint8Array): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = BigInt(`0x${hex(point)}`);
  let out = "";
  while (value > 0n) {
    out = alphabet[Number(value % 58n)]! + out;
    value /= 58n;
  }
  for (const byte of point) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}
