// The fixed test vectors (T9) from fixed inputs. `node --import ./scripts/resolve-ts.mjs
// packages/settlement-crypto/tests/vectors.ts` rewrites vectors.json; the tests check the
// library still produces it, and cross-check it against S1's Rust helper.

import { writeFile } from "node:fs/promises";
import {
  bjToBytes64,
  combineScalars,
  deriveShare,
  dleqGenerators,
  encryptReveal,
  lockOwner,
  packPoint,
  poseidon,
  ready,
  revealKey,
  sharePublic,
  splitKeyAddress,
  toBytes32,
  type LockTerms,
} from "../src/index.ts";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
/** A fixed "wallet seed": bytes 0..63. */
export const VECTOR_SEED = Uint8Array.from({ length: 64 }, (_, at) => at);

export async function vectors(): Promise<Record<string, unknown>> {
  await ready();
  const shares = [0, 1, 7, 4_294_967_295].map((index) => {
    const s = deriveShare(VECTOR_SEED, index);
    const pub = sharePublic(s);
    return { index, s: s.toString(), sEd: hex(pub.ed), sBj: hex(packPoint(pub.bj)), sBjXY: hex(bjToBytes64(pub.bj)) };
  });
  const u = deriveShare(VECTOR_SEED, 100);
  const m = deriveShare(VECTOR_SEED, 101);
  const split = splitKeyAddress(sharePublic(u).ed, sharePublic(m).ed);
  const rho = deriveShare(VECTOR_SEED, 200);
  const k = deriveShare(VECTOR_SEED, 201);
  const s = deriveShare(VECTOR_SEED, 202);
  const w = 0x00_1122_3344_5566_7788_99aa_bbcc_ddee_ff00_1122_3344_5566_7788_99aa_bbcc_ddeen;
  const [sc, pc, sr, pr] = [300, 301, 302, 303].map((index) => sharePublic(deriveShare(VECTOR_SEED, index)).bj);
  const terms: LockTerms = {
    claimantShare: sc!,
    claimantKey: pc!,
    refunderShare: sr!,
    refunderKey: pr!,
    codeHash: poseidon(w),
    refundSlot: 1_000_000n,
    lateClaimSlot: 2_000_000n,
    refundOwner: 123_456_789n,
    feeBps: 25,
  };
  return {
    note: "Fixed inputs; every value is produced by b2-settlement-crypto and cross-checked against S1 (tests/settlement.test.ts).",
    seed: hex(VECTOR_SEED),
    shares,
    splitKey: { u: u.toString(), m: m.toString(), x: combineScalars(u, m).toString(), address: split.address, point: hex(split.point) },
    reveal: { s: s.toString(), rho: rho.toString(), key: hex(bjToBytes64(revealKey(rho))), k: k.toString(), reveal: hex(encryptReveal(s, revealKey(rho), k)) },
    authCode: { w: hex(toBytes32(w)), W: hex(toBytes32(poseidon(w))) },
    lock: {
      claimantShare: hex(bjToBytes64(terms.claimantShare)),
      claimantKey: hex(bjToBytes64(terms.claimantKey)),
      refunderShare: hex(bjToBytes64(terms.refunderShare)),
      refunderKey: hex(bjToBytes64(terms.refunderKey)),
      codeHash: hex(toBytes32(terms.codeHash)),
      refundSlot: terms.refundSlot.toString(),
      lateClaimSlot: terms.lateClaimSlot.toString(),
      refundOwner: hex(toBytes32(terms.refundOwner)),
      feeBps: terms.feeBps,
      owner: hex(lockOwner(terms)),
    },
    generators: { hEd: hex(dleqGenerators().hEd), hBj: hex(bjToBytes64(dleqGenerators().hBj)) },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await writeFile(new URL("./vectors.json", import.meta.url), `${JSON.stringify(await vectors(), null, 2)}\n`);
}
