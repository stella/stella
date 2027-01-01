import { panic } from "better-result";
import { Buffer } from "node:buffer";
import type { FileHandle } from "node:fs/promises";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const READ_BYTES = 256 * 1024;

export type UnnamedFile = {
  fd: number;
  /** What has been appended so far. */
  sizeBytes: () => number;
  append: (bytes: Uint8Array) => Promise<void>;
  /**
   * The bytes from `start` to before `end`. Every call reads at its own
   * place, so the same bytes can be read again and beside an append.
   */
  read: (start: number, end: number) => AsyncGenerator<Uint8Array>;
};

const unnamedFile = (handle: FileHandle): UnnamedFile => {
  let size = 0;
  return {
    fd: handle.fd,
    sizeBytes: () => size,
    append: async (bytes) => {
      let done = 0;
      while (done < bytes.byteLength) {
        const { bytesWritten } = await handle.write(
          bytes,
          done,
          bytes.byteLength - done,
          size,
        );
        done += bytesWritten;
        size += bytesWritten;
      }
    },
    async *read(start, end) {
      let at = start;
      const stop = Math.min(end, size);
      while (at < stop) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_BYTES, stop - at));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
        if (bytesRead === 0) {
          panic("An unnamed file ended before the bytes written to it");
        }
        at += bytesRead;
        yield chunk.subarray(0, bytesRead);
      }
    },
  };
};

/**
 * Runs `work` with a private temporary file whose name is removed before
 * anything is written to it. Its open descriptor is the only way to it: no
 * other process can open it by a path, and the system frees it when `work`
 * settles or the process ends, however it ends.
 */
export const withUnnamedFile = async <T>(
  work: (file: UnnamedFile) => Promise<T>,
): Promise<T> => {
  const directory = await mkdtemp(path.join(tmpdir(), "stella-unnamed-"));
  let handle: FileHandle;
  try {
    handle = await open(path.join(directory, "file"), "wx+", 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  try {
    return await work(unnamedFile(handle));
  } finally {
    await handle.close();
  }
};
