import { beforeAll, describe, expect, it } from "vitest";
import { startFailure } from "../../src/boot-message.js";
import { PinError, fetchPinned, sha256Hex, type Pin } from "../../src/pins.js";

beforeAll(() => {
  (globalThis as { self?: unknown }).self ??= { location: new URL("https://b2.test/") };
});

async function pinned(text: string): Promise<{ pin: Pin; bytes: Uint8Array }> {
  const bytes = new TextEncoder().encode(text);
  return { pin: { label: "vault key deposit/pk.bin", url: "/pinned/deposit", sha256: await sha256Hex(bytes) }, bytes };
}

/** A fetch that fails (network error) `failures` times, then answers with `bytes`. */
function flaky(failures: number, bytes: Uint8Array): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  return {
    fetch: (async () => {
      calls++;
      if (calls <= failures) throw new TypeError("Failed to fetch");
      return new Response(bytes as BodyInit);
    }) as typeof fetch,
    calls: () => calls,
  };
}

describe("pinned downloads", () => {
  it("a download failing twice then succeeding loads correctly, after 1 s and 2 s", async () => {
    const { pin, bytes } = await pinned("the pinned bytes");
    const source = flaky(2, bytes);
    const waits: number[] = [];
    const progress: number[] = [];
    const got = await fetchPinned(pin, { fetch: source.fetch, sleep: async (ms) => void waits.push(ms), onProgress: (loaded) => progress.push(loaded) });
    expect(new TextDecoder().decode(got)).toBe("the pinned bytes");
    expect(source.calls()).toBe(3);
    expect(waits).toEqual([1000, 2000]);
    expect(progress.at(-1)).toBe(bytes.length);
  });

  it("a download failing four times shows the Retry error", async () => {
    const { pin, bytes } = await pinned("never arrives");
    const source = flaky(4, bytes);
    const waits: number[] = [];
    const failure = await fetchPinned(pin, { fetch: source.fetch, sleep: async (ms) => void waits.push(ms) }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PinError);
    expect((failure as PinError).reason).toBe("unreachable");
    expect(source.calls()).toBe(4);
    expect(waits).toEqual([1000, 2000, 4000]);
    const shown = startFailure({ file: (failure as PinError).label, reason: (failure as PinError).reason });
    expect(shown.retry).toBe(true);
    expect(shown.text).toBe("B2 cannot start: vault key deposit/pk.bin could not be downloaded. Check your connection and retry.");
  });

  it("bytes whose sha256 is not the pinned one are retried, then refused", async () => {
    const { pin } = await pinned("expected");
    const source = flaky(0, new TextEncoder().encode("tampered"));
    const failure = await fetchPinned(pin, { fetch: source.fetch, sleep: async () => undefined }).catch((error: unknown) => error);
    expect((failure as PinError).reason).toBe("mismatch");
    expect(source.calls()).toBe(4);
    expect(startFailure({ file: pin.label, reason: "mismatch" }).text).toContain("is not the file this version of B2 expects");
  });

  it("a file from another origin is refused without a request", async () => {
    const source = flaky(0, new Uint8Array());
    const failure = await fetchPinned({ label: "elsewhere", url: "https://example.com/x", sha256: "00" }, { fetch: source.fetch }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PinError);
    expect(source.calls()).toBe(0);
  });
});
