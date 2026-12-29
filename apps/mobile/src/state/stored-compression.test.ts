import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { gunzipSync, inflateRawSync } from "node:zlib";

import { assertProperty } from "@stll/property-testing";

import { StoredCompressionStream } from "@/state/stored-compression";

const compressed = async (
  format: CompressionFormat,
  chunks: readonly Uint8Array<ArrayBuffer>[],
): Promise<Uint8Array> => {
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start: (controller) => {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
  return await new Response(
    source.pipeThrough(new StoredCompressionStream(format)),
  ).bytes();
};

/** Reading fails on a wrong checksum, length or block. */
const READERS = { "deflate-raw": inflateRawSync, gzip: gunzipSync } as const;

const readsBack = (format: keyof typeof READERS) =>
  fc.asyncProperty(
    fc.array(fc.uint8Array({ maxLength: 400 }), { maxLength: 5 }),
    async (chunks) => {
      const parts = chunks.map((chunk) => new Uint8Array(chunk));
      const read = READERS[format](await compressed(format, parts));
      expect(Buffer.compare(read, Buffer.concat(parts))).toBe(0);
    },
  );

describe("a compression stream that stores", () => {
  test("raw data reads back as written", async () => {
    await assertProperty(
      "raw data reads back as written",
      readsBack("deflate-raw"),
    );
  });

  test("a gzip file reads back as written", async () => {
    await assertProperty(
      "a gzip file reads back as written",
      readsBack("gzip"),
    );
  });

  test.each(["deflate-raw", "gzip"] as const)(
    "%s splits what is longer than one block",
    async (format) => {
      const long = new Uint8Array(65_535 * 2 + 1).map((_, at) => at % 251);
      const read = READERS[format](await compressed(format, [long]));
      expect(Buffer.compare(read, Buffer.from(long))).toBe(0);
    },
  );

  test("reads only the part of a buffer a view shows", async () => {
    const view = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
    expect([...gunzipSync(await compressed("gzip", [view]))]).toEqual([
      1, 2, 3,
    ]);
  });

  test("refuses a format it does not write", () => {
    expect(() => new StoredCompressionStream("deflate")).toThrow(
      "Unsupported compression format",
    );
  });
});
