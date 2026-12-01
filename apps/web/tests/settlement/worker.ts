// b2-settlement-crypto in a browser worker (T11): the fixed vectors, a reveal,
// a signature and timed DLEQ proofs, posted back to the page.

import * as sc from "b2-settlement-crypto";

interface Vectors {
  readonly seed: string;
  readonly shares: readonly { index: number; s: string; sEd: string; sBj: string }[];
  readonly splitKey: { u: string; m: string; address: string };
  readonly reveal: { s: string; rho: string; k: string; reveal: string };
  readonly authCode: { w: string; W: string };
  readonly lock: Record<string, string | number>;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (text: string) => Uint8Array.from(text.match(/../g)!.map((pair) => Number.parseInt(pair, 16)));
const ms = (run: () => unknown) => {
  const started = performance.now();
  const value = run();
  return { value, ms: performance.now() - started };
};

self.onmessage = async (event: MessageEvent<{ vectors: Vectors; runs: number }>) => {
  const { vectors, runs } = event.data;
  try {
    await sc.ready();
    const seed = fromHex(vectors.seed);
    const shares = vectors.shares.map((entry) => {
      const s = sc.deriveShare(seed, entry.index);
      const pub = sc.sharePublic(s);
      return { index: entry.index, s: s.toString(), sEd: hex(pub.ed), sBj: hex(sc.packPoint(pub.bj)) };
    });
    const u = BigInt(vectors.splitKey.u);
    const m = BigInt(vectors.splitKey.m);
    const address = sc.splitKeyAddress(sc.sharePublic(u).ed, sc.sharePublic(m).ed).address;
    const rho = BigInt(vectors.reveal.rho);
    const s = BigInt(vectors.reveal.s);
    const reveal = hex(sc.encryptReveal(s, sc.revealKey(rho), BigInt(vectors.reveal.k)));
    const opened = sc.decryptReveal(fromHex(vectors.reveal.reveal), rho, sc.sharePublic(s).bj).toString();
    const lock = vectors.lock;
    const owner = hex(
      sc.lockOwner({
        claimantShare: sc.bjFromBytes64(fromHex(lock["claimantShare"] as string)),
        claimantKey: sc.bjFromBytes64(fromHex(lock["claimantKey"] as string)),
        refunderShare: sc.bjFromBytes64(fromHex(lock["refunderShare"] as string)),
        refunderKey: sc.bjFromBytes64(fromHex(lock["refunderKey"] as string)),
        codeHash: sc.fromBytes32(fromHex(lock["codeHash"] as string)),
        refundSlot: BigInt(lock["refundSlot"] as string),
        lateClaimSlot: BigInt(lock["lateClaimSlot"] as string),
        refundOwner: sc.fromBytes32(fromHex(lock["refundOwner"] as string)),
        feeBps: lock["feeBps"] as number,
      }),
    );
    const codeHash = hex(sc.toBytes32(sc.poseidon(sc.fromBytes32(fromHex(vectors.authCode.w)))));
    const x = sc.combineScalars(u, m);
    const message = new TextEncoder().encode("b2 settlement worker");
    // The browser's own Ed25519 (WebCrypto) verifies the scalar signature.
    const key = await crypto.subtle.importKey("raw", new Uint8Array(sc.edPublic(x)), { name: "Ed25519" }, false, ["verify"]);
    const signed = await crypto.subtle.verify({ name: "Ed25519" }, key, new Uint8Array(sc.signWithScalar(x, message)), message);
    const dleq: { proveMs: number; verifyMs: number; bytes: number; verified: boolean }[] = [];
    for (let run = 0; run < runs; run++) {
      const share = sc.randomShare();
      const pub = sc.sharePublic(share);
      const proof = ms(() => sc.proveDleq(share, `worker-${run}`));
      const check = ms(() => sc.verifyDleq(pub.ed, sc.packPoint(pub.bj), proof.value as Uint8Array, `worker-${run}`));
      dleq.push({ proveMs: Math.round(proof.ms), verifyMs: Math.round(check.ms), bytes: (proof.value as Uint8Array).length, verified: check.value as boolean });
    }
    self.postMessage({ ok: true, shares, address, reveal, opened, owner, codeHash, signed, dleq, isolated: (self as unknown as { crossOriginIsolated: boolean }).crossOriginIsolated });
  } catch (error) {
    self.postMessage({ ok: false, error: String(error) });
  }
};
