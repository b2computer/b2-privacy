/**
 * A local QR Code (byte mode, version 4, ECC L) as an SVG string. No network.
 * Version 4 holds 80 data bytes, enough for a Solana address.
 */

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x *= 2;
    if (x & 256) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
})();
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0);

function rsRemainder(data: Uint8Array, nsym: number): Uint8Array {
  let gen = [1];
  for (let i = 0; i < nsym; i++) {
    const next = Array.from({ length: gen.length + 1 }, () => 0);
    for (let j = 0; j < gen.length; j++) {
      next[j] = (next[j] ?? 0) ^ (gen[j] ?? 0);
      next[j + 1] = (next[j + 1] ?? 0) ^ mul(gen[j] ?? 0, EXP[i] ?? 0);
    }
    gen = next;
  }
  const ecc = new Uint8Array(nsym);
  for (const byte of data) {
    const factor = byte ^ ecc[0]!;
    ecc.copyWithin(0, 1);
    ecc[nsym - 1] = 0;
    if (!factor) continue;
    for (let j = 0; j < nsym; j++) ecc[j] = (ecc[j] ?? 0) ^ mul(gen[j + 1] ?? 0, factor);
  }
  return ecc;
}

const SIZE = 33;
const DATA_BYTES = 80;
const ECC_BYTES = 20;
const ALIGN = 26;
/** ECC L, mask 0. */
const FORMAT = 0b111011111000100;

function dataBits(payload: Uint8Array): Uint8Array {
  const bits: number[] = [];
  const push = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >> i) & 1);
  };
  push(0b0100, 4);
  push(payload.length, 8);
  for (const byte of payload) push(byte, 8);
  for (let i = 0; i < 4 && bits.length < DATA_BYTES * 8; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const pad = [0b11101100, 0b00010001];
  let p = 0;
  while (bits.length < DATA_BYTES * 8) push(pad[p++ % 2]!, 8);
  const out = new Uint8Array(DATA_BYTES);
  for (let i = 0; i < DATA_BYTES; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b]!;
    out[i] = v;
  }
  return out;
}

function paintFinder(grid: boolean[][], x: number, y: number): void {
  for (let r = -1; r < 8; r++) {
    for (let c = -1; c < 8; c++) {
      const rr = y + r;
      const cc = x + c;
      if (rr < 0 || rr >= SIZE || cc < 0 || cc >= SIZE) continue;
      const dr = r;
      const dc = c;
      const dark = r >= 0 && r <= 6 && c >= 0 && c <= 6 && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
      grid[rr]![cc] = dark;
    }
  }
}

function reserved(r: number, c: number): boolean {
  const finder = (x: number, y: number) => r >= y - 1 && r <= y + 7 && c >= x - 1 && c <= x + 7;
  if (finder(0, 0) || finder(SIZE - 7, 0) || finder(0, SIZE - 7)) return true;
  if (r === 6 || c === 6) return true;
  if (r >= ALIGN - 2 && r <= ALIGN + 2 && c >= ALIGN - 2 && c <= ALIGN + 2) return true;
  if (c <= 8 && r <= 8) return true;
  if (c >= SIZE - 8 && r <= 8) return true;
  if (c <= 8 && r >= SIZE - 8) return true;
  return false;
}

/**
 * Draws `text` as a QR SVG (black modules on white). UTF-8, at most 78 bytes.
 */
export function qrSvg(text: string): string {
  const payload = new TextEncoder().encode(text);
  if (payload.length > 78) throw new Error("that string is too long for this QR");
  const data = dataBits(payload);
  const code = Uint8Array.from([...data, ...rsRemainder(data, ECC_BYTES)]);
  const grid = Array.from({ length: SIZE }, () => Array.from({ length: SIZE }, () => false));
  paintFinder(grid, 0, 0);
  paintFinder(grid, SIZE - 7, 0);
  paintFinder(grid, 0, SIZE - 7);
  for (let i = 8; i < SIZE - 8; i++) {
    grid[6]![i] = i % 2 === 0;
    grid[i]![6] = i % 2 === 0;
  }
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      grid[ALIGN + dr]![ALIGN + dc] = Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0);
    }
  }
  for (let i = 0; i < 6; i++) {
    grid[8]![i] = ((FORMAT >> (14 - i)) & 1) === 1;
    grid[i]![8] = ((FORMAT >> (14 - i)) & 1) === 1;
  }
  grid[8]![7] = ((FORMAT >> 8) & 1) === 1;
  grid[8]![8] = ((FORMAT >> 7) & 1) === 1;
  grid[7]![8] = ((FORMAT >> 6) & 1) === 1;
  for (let i = 0; i < 8; i++) grid[8]![SIZE - 1 - i] = ((FORMAT >> i) & 1) === 1;
  for (let i = 0; i < 7; i++) grid[SIZE - 1 - i]![8] = ((FORMAT >> i) & 1) === 1;
  grid[SIZE - 8]![8] = true;

  let bit = 0;
  const total = code.length * 8;
  let up = true;
  for (let col = SIZE - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < SIZE; i++) {
      const r = up ? SIZE - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (reserved(r, c)) continue;
        const v = bit < total ? (code[bit >> 3]! >> (7 - (bit & 7))) & 1 : 0;
        bit++;
        grid[r]![c] = (v === 1) !== ((r + c) % 2 === 0);
      }
    }
    up = !up;
  }

  const modules: string[] = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (grid[r]![c]) modules.push(`M${c + 4} ${r + 4}h1v1h-1z`);
    }
  }
  const dim = SIZE + 8;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" aria-hidden="true"><rect width="${dim}" height="${dim}" fill="#fff"/><path fill="#000" d="${modules.join("")}"/></svg>`;
}
