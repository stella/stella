import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { withUnnamedFile } from "@/api/lib/files/unnamed-file";
import type { UnnamedFile } from "@/api/lib/files/unnamed-file";

const bytesOf = async (chunks: AsyncIterable<Uint8Array>) =>
  Buffer.concat(await Array.fromAsync(chunks));

describe("an unnamed file", () => {
  test("gives back any part of what was appended, as often as it is read", async () => {
    const written = Buffer.from(
      Array.from({ length: 700_000 }, (_, index) => (index * 31) % 251),
    );

    await withUnnamedFile(async (file) => {
      await file.append(written.subarray(0, 300_001));
      expect(await bytesOf(file.read(0, file.sizeBytes()))).toEqual(
        written.subarray(0, 300_001),
      );
      await file.append(new Uint8Array());
      await file.append(written.subarray(300_001));
      expect(file.sizeBytes()).toBe(written.byteLength);

      for (const [start, end] of [
        [0, written.byteLength],
        [0, written.byteLength],
        [299_990, 600_123],
        [5, 5],
        [699_999, 900_000],
      ] as const) {
        // db-await-in-loop: reads of a local file, no database
        expect(await bytesOf(file.read(start, end))).toEqual(
          written.subarray(start, end),
        );
      }
    });
  });

  test("can no longer be read once its use has settled, also after a failure", async () => {
    const kept: UnnamedFile[] = [];
    const failure = new DOMException("stopped", "AbortError");

    await withUnnamedFile(async (file) => {
      kept.push(file);
      await file.append(Buffer.from("text"));
    });
    expect(
      await rejectionOf(
        withUnnamedFile(async (file) => {
          kept.push(file);
          await file.append(Buffer.from("text"));
          return await Promise.reject(failure);
        }),
      ),
    ).toBe(failure);

    expect(kept).toHaveLength(2);
    for (const file of kept) {
      // db-await-in-loop: reads of a local file, no database
      expect(await rejectionOf(bytesOf(file.read(0, 4)))).toMatchObject({
        code: "EBADF",
      });
    }
  });

  test("a process that is killed while it holds one leaves nothing on disk", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "unnamed-file-test-"));
    try {
      const temporary = path.join(directory, "tmp");
      await mkdir(temporary);
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          "-e",
          `const { withUnnamedFile } = await import(${JSON.stringify(path.join(import.meta.dir, "unnamed-file.ts"))});
await withUnnamedFile(async (file) => {
  await file.append(new Uint8Array(1_000_000).fill(65));
  process.stdout.write(String(file.sizeBytes()));
  await new Promise((resolve) => setTimeout(resolve, 60_000));
});`,
        ],
        env: { ...process.env, TMPDIR: temporary },
        stdout: "pipe",
        stderr: "inherit",
      });
      const first = await child.stdout.getReader().read();
      if (first.value === undefined) {
        panic("The child has to hold its file before it is killed");
      }
      expect(Buffer.from(first.value).toString()).toBe("1000000");
      // While it is in use there is already no name to open it by.
      expect(await readdir(temporary)).toEqual([]);
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(await readdir(temporary)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
