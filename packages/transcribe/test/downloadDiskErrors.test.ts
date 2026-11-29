import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeServer, tempDir, type FakeServer } from "./helpers.js";

// Make the next file opened for writing fail or perform partial/zero-byte writes.
const disk = vi.hoisted(() => ({ fail: null as null | "open" | "write" | "partial" | "zero" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      if (disk.fail === "open") throw enospc();
      const fh = await real.open(...args);
      if (disk.fail === "write") {
        fh.write = (async () => {
          throw enospc();
        }) as typeof fh.write;
      } else if (disk.fail === "partial") {
        const realWrite = fh.write.bind(fh);
        fh.write = (async (buf: Uint8Array, ...rest: unknown[]) => {
          if (rest.length === 0 && buf.byteLength > 1) {
            return realWrite(buf.subarray(0, Math.ceil(buf.byteLength / 2)));
          }
          return (realWrite as (...a: unknown[]) => ReturnType<typeof fh.write>)(buf, ...rest);
        }) as typeof fh.write;
      } else if (disk.fail === "zero") {
        fh.write = (async (buf: Uint8Array) => ({ bytesWritten: 0, buffer: buf })) as typeof fh.write;
      }
      return fh;
    },
  };
});

const { downloadVerified, ModelWriteError } = await import("../src/models.js");

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const body = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
let server: FakeServer;

beforeEach(async () => {
  server = await fakeServer((_req, res) => {
    res.setHeader("content-length", body.length);
    res.end(body);
  });
});

afterEach(async () => {
  disk.fail = null;
  await server.close();
});

describe("downloadVerified when the disk fails", () => {
  it.each(["write", "open"] as const)("says the disk is full, not that the connection dropped (fails on %s)", async (where) => {
    disk.fail = where;
    const dest = join(tempDir(), "model.bin");
    const result = downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model");
    await expect(result).rejects.toBeInstanceOf(ModelWriteError);
    await expect(result).rejects.toThrow(`Could not save Test model to ${dest}: the disk is full (ENOSPC)`);
    await expect(result).rejects.not.toThrow(/connection dropped/);
  });

  it("still downloads normally when the disk is fine", async () => {
    const dest = join(tempDir(), "model.bin");
    await expect(downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model")).resolves.toBeUndefined();
  });

  it("writes the entire chunk when FileHandle.write performs partial writes", async () => {
    disk.fail = "partial";
    const dest = join(tempDir(), "model.bin");
    let reported = 0;
    await expect(
      downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model", undefined, (n) => {
        reported += n;
      }),
    ).resolves.toBeUndefined();
    expect(reported).toBe(body.length);
    expect(await readFile(dest)).toEqual(body);
  });

  it("fails with ModelWriteError instead of hanging when FileHandle.write writes 0 bytes", async () => {
    disk.fail = "zero";
    const dest = join(tempDir(), "model.bin");
    let reported = 0;
    const result = downloadVerified(`${server.url}/model.bin`, dest, sha(body), "Test model", undefined, (n) => {
      reported += n;
    });
    await expect(result).rejects.toBeInstanceOf(ModelWriteError);
    expect(reported).toBe(0);
  });
});
