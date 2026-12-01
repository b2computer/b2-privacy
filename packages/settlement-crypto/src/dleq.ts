// The cross-group DLEQ proof: S_ed = s·B on Ed25519 and S_bj = s·Base8 on
// BabyJubjub have the same discrete log s < 2^250. The construction of the
// Bitcoin–Monero atomic swap (arXiv 2101.12332, section 3.5), per bit of s:
//
//   C_i = b_i·B + r_i·H_ed      D_i = b_i·Base8 + s_i·H_bj
//
// with Σ 2^i r_i ≡ 0 (mod L) and Σ 2^i s_i ≡ 0 (mod r), so Σ 2^i C_i = S_ed and
// Σ 2^i D_i = S_bj; and a ring signature per bit, over both groups at once with
// one challenge, proving "C_i and D_i open to 0" or "C_i − B and D_i − Base8
// open to 0" with the same choice in both groups. Non-interactive by
// Fiat–Shamir (SHA-256, 128-bit challenges) over a transcript of the domain
// tag, the caller's context, S_ed and S_bj. Commitments travel as eighths
// (C'_i = C_i/8, D'_i = D_i/8) and the verifier multiplies by 8, so every
// commitment it uses is in the prime-order subgroup without a subgroup check.
// See docs/notes/skas-s2.md for the layout and the generators.

import { ed25519_hasher } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { BASE8, base8, bjAdd, bjFixedMinus, bjEquals, bjSub, bjSumPow2, bjTimes8, FixedBase, isIdentity, onCurve, packPoint, pointFromY, type BjPoint } from "./babyjub.ts";
import { EdPoint, validateEdPoint } from "./ed25519.ts";
import { bigToBytesBE, bigToBytesLE, bytesToBigBE, bytesToBigLE, concatBytes, equalBytes, invert, L, mod, P, R, randomScalar, SHARE_BITS, u32be, utf8 } from "./field.ts";
import { checkShare, sharePublic } from "./shares.ts";
import { validateBjPoint } from "./validate.ts";

export const DLEQ_TAG = "b2/settlement/dleq/v1";
export const H_ED_DST = "b2/settlement/dleq/v1/H_ed";
export const H_BJ_TAG = "b2/settlement/dleq/v1/H_bj";
const CHALLENGE_BYTES = 16;
const BIT_BYTES = 32 + 64 + CHALLENGE_BYTES + 32 * 4;
/** The proof's length: 250 bits of 240 bytes. */
export const DLEQ_PROOF_BYTES = SHARE_BITS * BIT_BYTES;

interface Generators {
  /** Ed25519: H, and B/8, H/8. */
  hEd: EdPoint;
  bEighth: EdPoint;
  hEdEighth: EdPoint;
  /** BabyJubjub: H, and Base8/8, H/8, as fixed-base tables. */
  hBj: FixedBase;
  gBjEighth: FixedBase;
  hBjEighth: FixedBase;
}

/** H_bj: SHA-256(H_BJ_TAG || u32be(counter)) as y mod p, x even, times 8; the first that is a point and not the identity. */
export function hashToBabyJub(tag: string): BjPoint {
  for (let counter = 0; ; counter++) {
    const y = mod(bytesToBigBE(sha256(concatBytes(utf8(tag), u32be(counter)))), P);
    const point = pointFromY(y, false);
    if (!point) continue;
    const cleared = bjTimes8(point);
    if (!isIdentity(cleared)) return cleared;
  }
}

/** H_ed: RFC 9380 edwards25519_XMD:SHA-512_ELL2_RO_ of "generator" under H_ED_DST (cofactor cleared). */
export function hashToEd25519(dst: string): EdPoint {
  return ed25519_hasher.hashToCurve(utf8("generator"), { DST: dst }) as EdPoint;
}

let generators: Generators | undefined;
function gens(): Generators {
  if (generators) return generators;
  const hEd = hashToEd25519(H_ED_DST);
  const eighthL = invert(8n, L);
  const eighthR = invert(8n, R);
  const hBj = hashToBabyJub(H_BJ_TAG);
  generators = {
    hEd: hEd.precompute(8),
    bEighth: EdPoint.BASE.multiply(eighthL).precompute(8),
    hEdEighth: hEd.multiply(eighthL).precompute(8),
    hBj: new FixedBase(hBj),
    gBjEighth: new FixedBase(base8().mul(eighthR)),
    hBjEighth: new FixedBase(new FixedBase(hBj).mul(eighthR)),
  };
  return generators;
}

/** The generators, for the docs and the test vectors. */
export function dleqGenerators(): { hEd: Uint8Array; hBj: BjPoint } {
  return { hEd: gens().hEd.toBytes(), hBj: gens().hBj.point };
}

function transcript(sEd: Uint8Array, sBj: Uint8Array, context: Uint8Array): Uint8Array {
  return sha256(concatBytes(utf8(DLEQ_TAG), u32be(context.length), context, sEd, sBj, u32be(SHARE_BITS)));
}

function challenge(base: Uint8Array, bit: number, member: number, c: Uint8Array, d: Uint8Array, a1: EdPoint, a2: BjPoint): bigint {
  const digest = sha256(concatBytes(base, u32be(bit), Uint8Array.of(member), c, d, a1.toBytes(), packPoint(a2)));
  return bytesToBigBE(digest.subarray(0, CHALLENGE_BYTES));
}

const contextBytes = (context: Uint8Array | string) => (typeof context === "string" ? utf8(context) : context);

/** Blinders r_0..r_{n−1} mod `order` with Σ 2^i r_i ≡ 0. */
function blinders(order: bigint): bigint[] {
  const out: bigint[] = [];
  let sum = 0n;
  for (let bit = 0; bit < SHARE_BITS - 1; bit++) {
    const value = randomScalar(order);
    out.push(value);
    sum = mod(sum + (value << BigInt(bit)), order);
  }
  out.push(mod(-sum * invert(1n << BigInt(SHARE_BITS - 1), order), order));
  return out;
}

const edMul = (point: EdPoint, k: bigint) => (k === 0n ? EdPoint.ZERO : point.multiply(k));

/** A proof that S_ed = s·B and S_bj = s·Base8 share s, bound to `context` (e.g. the session id). */
export function proveDleq(s: bigint, context: Uint8Array | string): Uint8Array {
  checkShare(s);
  const g = gens();
  const pub = sharePublic(s);
  const base = transcript(pub.ed, packPoint(pub.bj), contextBytes(context));
  const rEd = blinders(L);
  const rBj = blinders(R);
  const out = new Uint8Array(DLEQ_PROOF_BYTES);
  for (let bit = 0; bit < SHARE_BITS; bit++) {
    const b = Number((s >> BigInt(bit)) & 1n);
    const cEighth = b ? g.bEighth.add(edMul(g.hEdEighth, rEd[bit]!)) : edMul(g.hEdEighth, rEd[bit]!);
    const dEighth = bjAdd(g.gBjEighth.mul(BigInt(b)), g.hBjEighth.mul(rBj[bit]!));
    const cBytes = cEighth.toBytes();
    const dBytes = concatBytes(bigToBytesBE(dEighth.x, 32), bigToBytesBE(dEighth.y, 32));
    const c = cEighth.multiplyUnsafe(8n);
    const d = bjTimes8(dEighth);
    const p1 = [c, c.subtract(EdPoint.BASE)];
    const p2 = [d, bjSub(d, BASE8)];
    const e = [0n, 0n];
    const z1 = [0n, 0n];
    const z2 = [0n, 0n];
    const a1 = randomScalar(L);
    const a2 = randomScalar(R);
    const other = 1 - b;
    e[other] = challenge(base, bit, b, cBytes, dBytes, g.hEd.multiply(a1), g.hBj.mul(a2));
    z1[other] = randomScalar(L);
    z2[other] = randomScalar(R);
    const otherA1 = g.hEd.multiply(z1[other]!).subtract(p1[other]!.multiplyUnsafe(e[other]!));
    const otherA2 = bjFixedMinus(g.hBj, z2[other]!, p2[other]!, e[other]!);
    e[b] = challenge(base, bit, other, cBytes, dBytes, otherA1, otherA2);
    z1[b] = mod(a1 + e[b]! * rEd[bit]!, L);
    z2[b] = mod(a2 + e[b]! * rBj[bit]!, R);
    out.set(concatBytes(cBytes, dBytes, bigToBytesBE(e[0]!, CHALLENGE_BYTES), bigToBytesLE(z1[0]!, 32), bigToBytesLE(z1[1]!, 32), bigToBytesBE(z2[0]!, 32), bigToBytesBE(z2[1]!, 32)), bit * BIT_BYTES);
  }
  rEd.fill(0n);
  rBj.fill(0n);
  return out;
}

/**
 * A counterparty's share, accepted only with its points valid and a valid
 * proof for `context`: returns S_ed and S_bj, throws otherwise.
 */
export function acceptShare(sEd: Uint8Array, sBj: Uint8Array, proof: Uint8Array, context: Uint8Array | string): { ed: EdPoint; bj: BjPoint } {
  const ed = validateEdPoint(sEd);
  const bj = validateBjPoint(sBj);
  if (!verifyDleq(sEd, sBj, proof, context)) throw new Error("the share's DLEQ proof does not verify");
  return { ed, bj };
}

/**
 * Whether `proof` shows that `sEd` (32 bytes) and `sBj` (32-byte packed
 * BabyJubjub) have the same discrete log below 2^250, for `context`. Both
 * points are validated first; any malformed input is a false.
 */
export function verifyDleq(sEd: Uint8Array, sBj: Uint8Array, proof: Uint8Array, context: Uint8Array | string): boolean {
  try {
    const edShare = validateEdPoint(sEd);
    const bjShare = validateBjPoint(sBj);
    if (proof.length !== DLEQ_PROOF_BYTES) return false;
    const g = gens();
    const base = transcript(sEd, sBj, contextBytes(context));
    const cs: EdPoint[] = [];
    const ds: BjPoint[] = [];
    for (let bit = 0; bit < SHARE_BITS; bit++) {
      const at = bit * BIT_BYTES;
      const cBytes = proof.subarray(at, at + 32);
      const dBytes = proof.subarray(at + 32, at + 96);
      const e0 = bytesToBigBE(proof.subarray(at + 96, at + 112));
      const z1 = [bytesToBigLE(proof.subarray(at + 112, at + 144)), bytesToBigLE(proof.subarray(at + 144, at + 176))];
      const z2 = [bytesToBigBE(proof.subarray(at + 176, at + 208)), bytesToBigBE(proof.subarray(at + 208, at + 240))];
      if (z1.some((z) => z >= L) || z2.some((z) => z >= R)) return false;
      const cEighth = EdPoint.fromBytes(cBytes, false);
      if (!equalBytes(cEighth.toBytes(), cBytes)) return false;
      const dEighth = { x: bytesToBigBE(dBytes.subarray(0, 32)), y: bytesToBigBE(dBytes.subarray(32)) };
      if (!onCurve(dEighth)) return false;
      const c = cEighth.multiplyUnsafe(8n);
      const d = bjTimes8(dEighth);
      const p1 = [c, c.subtract(EdPoint.BASE)];
      const p2 = [d, bjSub(d, BASE8)];
      const a1First = g.hEd.multiplyUnsafe(z1[0]!).subtract(p1[0]!.multiplyUnsafe(e0));
      const a2First = bjFixedMinus(g.hBj, z2[0]!, p2[0]!, e0);
      const e1 = challenge(base, bit, 0, cBytes, dBytes, a1First, a2First);
      const a1Second = g.hEd.multiplyUnsafe(z1[1]!).subtract(p1[1]!.multiplyUnsafe(e1));
      const a2Second = bjFixedMinus(g.hBj, z2[1]!, p2[1]!, e1);
      if (challenge(base, bit, 1, cBytes, dBytes, a1Second, a2Second) !== e0) return false;
      cs.push(c);
      ds.push(d);
    }
    let sum = EdPoint.ZERO;
    for (let bit = SHARE_BITS - 1; bit >= 0; bit--) sum = sum.double().add(cs[bit]!);
    return sum.equals(edShare) && bjEquals(bjSumPow2(ds), bjShare);
  } catch {
    return false;
  }
}
