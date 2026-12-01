import { describe, expect, it } from "vitest";
import { ChainStart, type ChainStartSteps } from "../../src/chain-start.js";

function steps(importSnapshot: ChainStartSteps<Uint8Array>["importSnapshot"]) {
  const log: string[] = [];
  const value: ChainStartSteps<Uint8Array> = {
    needed: async () => true,
    download: async (onProgress) => {
      log.push("download");
      onProgress(10, 10);
      return new Uint8Array([1, 2, 3]);
    },
    importSnapshot: async (bytes) => {
      log.push("import");
      return importSnapshot(bytes);
    },
    progress: (stage, fraction) => log.push(`${stage} ${fraction}`),
  };
  return { value, log };
}

describe("the first sync's snapshot import", () => {
  it("a failed snapshot import shows an error and does not start a replay on its own", async () => {
    const rejected = Object.assign(new Error("The chain snapshot did not match the chain."), { code: "SNAPSHOT_REJECTED" });
    const { value, log } = steps(async () => {
      throw rejected;
    });
    const start = new ChainStart(value);
    let replays = 0;
    const syncAll = async () => {
      replays++;
      return "synced";
    };

    await expect(start.sync(syncAll)).rejects.toBe(rejected);
    expect(start.failed).toBe(true);
    expect(start.ready).toBe(false);
    expect(replays).toBe(0);
    expect(log).toEqual(["download", "download 1", "import 0", "import"]);

    // "Try again": the import runs again from the downloaded bytes; still no replay.
    await expect(start.sync(syncAll)).rejects.toBe(rejected);
    expect(replays).toBe(0);
    expect(log.filter((entry) => entry === "download")).toHaveLength(1);
    expect(log.filter((entry) => entry === "import")).toHaveLength(2);

    // Only the user's choice starts the full replay.
    start.chooseReplay();
    await expect(start.sync(syncAll)).resolves.toBe("synced");
    expect(replays).toBe(1);
    expect(log.filter((entry) => entry === "import")).toHaveLength(2);
  });

  it("an accepted import lets the wallet sync, and is not repeated", async () => {
    const { value, log } = steps(async () => undefined);
    const start = new ChainStart(value);
    await expect(start.sync(async () => "synced")).resolves.toBe("synced");
    await expect(start.sync(async () => "again")).resolves.toBe("again");
    expect(start.ready).toBe(true);
    expect(log.filter((entry) => entry === "import")).toHaveLength(1);
  });

  it("a snapshot already imported in this browser is not downloaded", async () => {
    const { value, log } = steps(async () => undefined);
    const start = new ChainStart({ ...value, needed: async () => false });
    await expect(start.sync(async () => "synced")).resolves.toBe("synced");
    expect(log).toEqual([]);
  });
});
