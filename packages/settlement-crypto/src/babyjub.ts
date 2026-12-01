// BabyJubjub (EIP-2494) as the S1 circuit uses it (programs/vault/program/src/circuits/babyjub.rs):
// a·x² + y² = 1 + d·x²·y² over the BN254 scalar field, base point Base8 of the
// prime-order subgroup, and circomlib's `packPoint` encoding: y little-endian
// with the top bit of byte 31 set when x > (p − 1)/2.
//
// Arithmetic is in extended coordinates (X, Y, Z, T), x = X/Z, y = Y/Z, T = XY/Z,
// with the complete formulas for a ≠ −1 (add-2008-hwcd, dbl-2008-hwcd).

import { bytesToBigLE, invert, mod, P, R } from "./field.ts";

export const A = 168_700n;
export const D = 168_696n;

/** An affine point; coordinates are canonical field elements. */
export interface BjPoint {
  readonly x: bigint;
  readonly y: bigint;
}

interface Ext {
  readonly X: bigint;
  readonly Y: bigint;
  readonly Z: bigint;
  readonly T: bigint;
}

export const BASE8: BjPoint = Object.freeze({
  x: 5299619240641551281634865583518297030282874472190772894086521144482721001553n,
  y: 16950150798460657717958625567821834550301663161624707787222815936182638968203n,
});
export const IDENTITY: BjPoint = Object.freeze({ x: 0n, y: 1n });

const ZERO_EXT: Ext = { X: 0n, Y: 1n, Z: 1n, T: 0n };

function ext(point: BjPoint): Ext {
  return { X: point.x, Y: point.y, Z: 1n, T: (point.x * point.y) % P };
}

function affine(point: Ext): BjPoint {
  const zInv = invert(point.Z, P);
  return { x: (point.X * zInv) % P, y: (point.Y * zInv) % P };
}

function add(p: Ext, q: Ext): Ext {
  const a = (p.X * q.X) % P;
  const b = (p.Y * q.Y) % P;
  const c = (((D * p.T) % P) * q.T) % P;
  const d = (p.Z * q.Z) % P;
  const e = mod((p.X + p.Y) * (q.X + q.Y) - a - b, P);
  const f = mod(d - c, P);
  const g = (d + c) % P;
  const h = mod(b - A * a, P);
  return { X: (e * f) % P, Y: (g * h) % P, Z: (f * g) % P, T: (e * h) % P };
}

function double(p: Ext): Ext {
  const a = (p.X * p.X) % P;
  const b = (p.Y * p.Y) % P;
  const c = (2n * p.Z * p.Z) % P;
  const d = (A * a) % P;
  const e = mod((p.X + p.Y) * (p.X + p.Y) - a - b, P);
  const g = (d + b) % P;
  const f = mod(g - c, P);
  const h = mod(d - b, P);
  return { X: (e * f) % P, Y: (g * h) % P, Z: (f * g) % P, T: (e * h) % P };
}

function negateExt(p: Ext): Ext {
  return { X: mod(-p.X, P), Y: p.Y, Z: p.Z, T: mod(-p.T, P) };
}

/** `k·point` for any curve point and any k ≥ 0, 4-bit windows from the top. */
function mulExt(point: Ext, k: bigint): Ext {
  if (k < 0n) throw new Error("negative scalar");
  const table: Ext[] = [ZERO_EXT, point];
  for (let at = 2; at < 16; at++) table.push(add(table[at - 1]!, point));
  let acc = ZERO_EXT;
  const nibbles = k.toString(16);
  for (const digit of nibbles) {
    acc = double(double(double(double(acc))));
    const nibble = Number.parseInt(digit, 16);
    if (nibble !== 0) acc = add(acc, table[nibble]!);
  }
  return acc;
}

/** A fixed base with every `j·16^i·base` precomputed: a multiplication is additions only. */
export class FixedBase {
  readonly #windows: Ext[][] = [];
  readonly point: BjPoint;

  constructor(point: BjPoint, bits = 256) {
    this.point = point;
    let base = ext(point);
    for (let window = 0; window < Math.ceil(bits / 4); window++) {
      const row: Ext[] = [ZERO_EXT, base];
      for (let at = 2; at < 16; at++) row.push(add(row[at - 1]!, base));
      this.#windows.push(row);
      base = double(double(double(double(base))));
    }
  }

  mulExt(k: bigint): Ext {
    if (k < 0n || k >> BigInt(4 * this.#windows.length) !== 0n) throw new Error("scalar out of range for this table");
    let acc = ZERO_EXT;
    for (let window = 0; k !== 0n; window++, k >>= 4n) {
      const nibble = Number(k & 15n);
      if (nibble !== 0) acc = add(acc, this.#windows[window]![nibble]!);
    }
    return acc;
  }

  mul(k: bigint): BjPoint {
    return affine(this.mulExt(k));
  }
}

let base8Table: FixedBase | undefined;
export function base8(): FixedBase {
  return (base8Table ??= new FixedBase(BASE8));
}

export function bjAdd(p: BjPoint, q: BjPoint): BjPoint {
  return affine(add(ext(p), ext(q)));
}

export function bjNegate(p: BjPoint): BjPoint {
  return { x: mod(-p.x, P), y: p.y };
}

export function bjSub(p: BjPoint, q: BjPoint): BjPoint {
  return bjAdd(p, bjNegate(q));
}

export function bjMul(point: BjPoint, k: bigint): BjPoint {
  return affine(mulExt(ext(point), k));
}

/** `8·point`: three doublings. */
export function bjTimes8(point: BjPoint): BjPoint {
  return affine(double(double(double(ext(point)))));
}

/** `a·fixed + b·point` with one conversion to affine. */
export function bjLinear(fixed: FixedBase, a: bigint, point: BjPoint, b: bigint): BjPoint {
  return affine(add(fixed.mulExt(a), mulExt(ext(point), b)));
}

/** `a·fixed − b·point`. */
export function bjFixedMinus(fixed: FixedBase, a: bigint, point: BjPoint, b: bigint): BjPoint {
  return affine(add(fixed.mulExt(a), negateExt(mulExt(ext(point), b))));
}

/** `Σ 2^i · points[i]`, by Horner's rule from the last point. */
export function bjSumPow2(points: readonly BjPoint[]): BjPoint {
  let acc = ZERO_EXT;
  for (let at = points.length - 1; at >= 0; at--) acc = add(double(acc), ext(points[at]!));
  return affine(acc);
}

export function bjEquals(p: BjPoint, q: BjPoint): boolean {
  return p.x === q.x && p.y === q.y;
}

export function isIdentity(p: BjPoint): boolean {
  return p.x === 0n && p.y === 1n;
}

export function onCurve(p: BjPoint): boolean {
  if (p.x < 0n || p.x >= P || p.y < 0n || p.y >= P) return false;
  const xx = (p.x * p.x) % P;
  const yy = (p.y * p.y) % P;
  return mod(A * xx + yy - 1n - ((((D * xx) % P) * yy) % P), P) === 0n;
}

export function inSubgroup(p: BjPoint): boolean {
  const q = mulExt(ext(p), R);
  return q.X === 0n && q.Y === q.Z;
}

/** circomlib `packPoint`: y little-endian, top bit of byte 31 = x > (p − 1)/2. */
export function packPoint(p: BjPoint): Uint8Array {
  const bytes = new Uint8Array(32);
  let y = p.y;
  for (let at = 0; at < 32; at++) {
    bytes[at] = Number(y & 0xffn);
    y >>= 8n;
  }
  if (p.x > (P - 1n) / 2n) bytes[31]! |= 0x80;
  return bytes;
}

// Tonelli–Shanks for P − 1 = 2^28 · Q.
const TWO_ADICITY = 28n;
const Q = (P - 1n) >> TWO_ADICITY;
/** 5 is a quadratic non-residue mod P. */
const NON_RESIDUE = 5n;

export function powMod(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  base = mod(base, modulus);
  while (exponent > 0n) {
    if (exponent & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    exponent >>= 1n;
  }
  return result;
}

/** A square root of `value` mod P, or undefined when it has none. */
export function sqrtMod(value: bigint): bigint | undefined {
  value = mod(value, P);
  if (value === 0n) return 0n;
  if (powMod(value, (P - 1n) / 2n, P) !== 1n) return undefined;
  let m = TWO_ADICITY;
  let c = powMod(NON_RESIDUE, Q, P);
  let t = powMod(value, Q, P);
  let root = powMod(value, (Q + 1n) / 2n, P);
  while (t !== 1n) {
    let i = 0n;
    let probe = t;
    while (probe !== 1n) {
      probe = (probe * probe) % P;
      i++;
    }
    const b = powMod(c, 1n << (m - i - 1n), P);
    m = i;
    c = (b * b) % P;
    t = (t * c) % P;
    root = (root * b) % P;
  }
  return root;
}

/** The curve point with this y and sign of x, if there is one. */
export function pointFromY(y: bigint, negative: boolean): BjPoint | undefined {
  if (y >= P) return undefined;
  const yy = (y * y) % P;
  const denominator = mod(A - D * yy, P);
  if (denominator === 0n) return undefined;
  const x = sqrtMod(mod(1n - yy, P) * invert(denominator, P));
  if (x === undefined) return undefined;
  if (x === 0n && negative) return undefined;
  const big = x > (P - 1n) / 2n;
  return { x: big === negative ? x : P - x, y };
}

/** circomlib `unpackPoint`, refusing non-canonical encodings (y ≥ p, or a sign bit on x = 0). */
export function unpackPoint(bytes: Uint8Array): BjPoint | undefined {
  if (bytes.length !== 32) return undefined;
  const negative = (bytes[31]! & 0x80) !== 0;
  const clear = new Uint8Array(bytes);
  clear[31]! &= 0x7f;
  return pointFromY(bytesToBigLE(clear), negative);
}
