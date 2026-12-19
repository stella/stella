import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  chunksOf,
  decodeChunkInto,
  encodeChunk,
  readBundledAsset,
} from "./chunks";

test("slices a file into whole chunks and a shorter last one", () => {
  expect(chunksOf(10, 3)).toEqual([
    [0, 3],
    [3, 3],
    [6, 3],
    [9, 1],
  ]);
  expect(chunksOf(6, 3)).toEqual([
    [0, 3],
    [3, 3],
  ]);
  expect(chunksOf(0, 3)).toEqual([]);
});

test("reassembles the bytes from slices decoded independently", () => {
  const bytes = Uint8Array.from({ length: 10 }, (_, index) => index * 25);
  const target = new Uint8Array(bytes.length);
  for (const [offset, length] of chunksOf(bytes.length, 3)) {
    const slice = bytes.subarray(offset, offset + length);
    const written = decodeChunkInto(
      Buffer.from(slice).toString("base64"),
      target,
      offset,
    );
    expect(written).toBe(length);
  }
  expect([...target]).toEqual([...bytes]);
});

test("an edited file crosses back in slices that decode to the same bytes", () => {
  // Every byte value, and more than one encoding step in a slice.
  const bytes = Uint8Array.from({ length: 20_000 }, (_, index) => index % 256);
  const target = new Uint8Array(bytes.length);
  for (const [offset, length] of chunksOf(bytes.length, 9000)) {
    const encoded = encodeChunk(bytes.subarray(offset, offset + length));
    expect(encoded).toBe(
      Buffer.from(bytes.subarray(offset, offset + length)).toString("base64"),
    );
    decodeChunkInto(encoded, target, offset);
  }
  expect([...target]).toEqual([...bytes]);
});

test("an offline asset crosses the bridge in exact slices including a short tail", async () => {
  const data = new Uint8Array(1024 * 1024 + 1);
  data.set([0, 97, 115, 109]);
  data[data.length - 1] = 255;
  const calls: number[] = [];
  const received = await readBundledAsset(async (offset, length) => {
    calls.push(offset);
    return await Promise.resolve({
      size: data.length,
      base64: encodeChunk(data.subarray(offset, offset + length)),
    });
  });
  expect(calls).toEqual(chunksOf(data.length).map(([offset]) => offset));
  expect(received).toEqual(data);
  expect(
    await rejectionOf(
      readBundledAsset(
        async () => await Promise.resolve({ size: 5, base64: "AA==" }),
      ),
    ),
  ).toMatchObject({
    message: expect.stringContaining("Incomplete viewer asset"),
  });
});
