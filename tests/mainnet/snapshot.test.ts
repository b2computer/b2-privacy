// The mainnet build's first start downloads the tree snapshot from
// B2_SNAPSHOT_URL and refuses it unless its sha256 is the pinned one.

import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { B2Error } from "b2-core";
import { downloadSnapshot } from "../../apps/desktop/src/main/network.js";
import { messageFor, toAppError } from "../../apps/desktop/src/main/engine.js";
import { fakeFiles, type FakeServer } from "./fakes.js";

const servers: FakeServer[] = [];
const dirs: string[] = [];
afterAll(async () => {
  for (const server of servers) await server.close();
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const original = new Uint8Array(Array.from({ length: 4096 }, (_, index) => (index * 31) & 0xff));
const pinned = createHash("sha256").update(original).digest("hex");

describe("snapshot download (mainnet build)", () => {
  it("a tampered snapshot is refused and not kept; the pinned one is accepted", async () => {
    let serve = original;
    const files = await fakeFiles(() => serve);
    servers.push(files);
    const dir = await mkdtemp(join(tmpdir(), "b2-snapshot-"));
    dirs.push(dir);
    const dest = join(dir, "snapshot.b2mirror");

    const tampered = new Uint8Array(original);
    tampered[100] = tampered[100]! ^ 1;
    serve = tampered;
    const refused = await downloadSnapshot({ url: `${files.url}/snapshot.b2mirror`, sha256: pinned, dest }).catch((caught: unknown) => caught);
    expect(refused).toBeInstanceOf(B2Error);
    expect((refused as B2Error).code).toBe("SNAPSHOT_HASH_MISMATCH");
    expect(toAppError(refused).message).toBe(messageFor("SNAPSHOT_HASH_MISMATCH"));
    expect(await readdir(dir), "nothing kept").toEqual([]);

    serve = original;
    await expect(downloadSnapshot({ url: `${files.url}/snapshot.b2mirror`, sha256: pinned, dest })).resolves.toEqual({ file: dest, sha256: pinned, bytes: original.length });
    expect(createHash("sha256").update(await readFile(dest)).digest("hex")).toBe(pinned);
    expect(files.requests.map((request) => request.method)).toEqual(["GET", "GET"]);
  });
});
