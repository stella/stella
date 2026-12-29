import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  decodePstListing,
  decodePstMessage,
  PST_PROPERTY_TYPE,
  pstInteger,
  pstTime,
} from "./wire";

const LISTING_HEADER = new Uint8Array([0x50, 0x53, 0x54, 0x4c, 0x01]);
const MESSAGE_HEADER = new Uint8Array([0x50, 0x53, 0x54, 0x4d, 0x01]);

const concatBytes = (...chunks: readonly Uint8Array[]): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const u32 = (value: number): Uint8Array => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
};

describe("PST wire decoder adversarial invariants", () => {
  const hostileWireBytes = (header: Uint8Array) =>
    fc.oneof(
      fc.uint8Array({ maxLength: 512 }),
      fc
        .uint8Array({ maxLength: 256 })
        .map((body) => concatBytes(header, body)),
      // Forged header with extreme u32 counts (e.g. 0xffffffff) to verify
      // decoders bail immediately without spinning or allocating.
      fc
        .tuple(
          fc.constantFrom(0xff_ff_ff_ff, 0x7f_ff_ff_ff, 1_000_000, 1, 2),
          fc.uint8Array({ maxLength: 64 }),
        )
        .map(([count, tail]) => concatBytes(header, u32(count), tail)),
    );

  test("decodePstListing never throws on arbitrary or header-forged bytes", async () => {
    await assertProperty(
      "decodePstListing never throws on arbitrary or header-forged bytes",
      fc.property(hostileWireBytes(LISTING_HEADER), (bytes) => {
        const result = decodePstListing(bytes);
        if (result !== null) {
          expect(typeof result.truncated).toBe("boolean");
          for (const [index, folder] of result.folders.entries()) {
            if (folder.parent !== null) {
              expect(folder.parent).toBeLessThan(index);
            }
          }
          for (const message of result.messages) {
            expect(message.folder).toBeLessThan(result.folders.length);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  test("decodePstMessage never throws on arbitrary or header-forged bytes", async () => {
    await assertProperty(
      "decodePstMessage never throws on arbitrary or header-forged bytes",
      fc.property(hostileWireBytes(MESSAGE_HEADER), (bytes) => {
        const result = decodePstMessage(bytes);
        if (result !== null) {
          expect(typeof result.attachmentsTruncated).toBe("boolean");
        }
      }),
      { numRuns: 500 },
    );
  });

  test("decodePstListing rejects trailing bytes, forward parents, and out-of-range message folders", () => {
    // Valid minimal listing: 1 root folder (parent=0xffffffff, depth=0, 0 props), 0 messages, truncated=0.
    const valid = concatBytes(
      LISTING_HEADER,
      u32(1),
      u32(0xff_ff_ff_ff),
      u32(0),
      u32(0),
      u32(0),
      new Uint8Array([0]),
    );
    expect(decodePstListing(valid)).toEqual({
      folders: [{ parent: null, depth: 0, properties: [] }],
      messages: [],
      truncated: false,
    });

    // Trailing byte must be rejected whole.
    expect(
      decodePstListing(concatBytes(valid, new Uint8Array([0]))),
    ).toBeNull();

    // Forward/self parent reference (parent=0 on folder 0) must be rejected.
    const selfParent = concatBytes(
      LISTING_HEADER,
      u32(1),
      u32(0),
      u32(0),
      u32(0),
      u32(0),
      new Uint8Array([0]),
    );
    expect(decodePstListing(selfParent)).toBeNull();

    // Message pointing at folder index 1 when only 1 folder exists.
    const badFolder = concatBytes(
      LISTING_HEADER,
      u32(1),
      u32(0xff_ff_ff_ff),
      u32(0),
      u32(0),
      u32(1),
      u32(1),
      u32(42),
      u32(0),
      new Uint8Array([0]),
    );
    expect(decodePstListing(badFolder)).toBeNull();
  });

  test("decodePstMessage enforces the maximum attachment nesting depth", () => {
    const buildNested = (depth: number): Uint8Array => {
      // Base message: 0 props, 0 recipients, 0 attachments, truncated=0.
      let payload = concatBytes(u32(0), u32(0), u32(0), new Uint8Array([0]));
      for (let level = 0; level < depth; level += 1) {
        // Wrapper message: 0 props, 0 recipients, 1 attachment (0 props, kind=2 message, payload), truncated=0.
        payload = concatBytes(
          u32(0),
          u32(0),
          u32(1),
          u32(0),
          new Uint8Array([2]),
          payload,
          new Uint8Array([0]),
        );
      }
      return concatBytes(MESSAGE_HEADER, payload);
    };

    expect(decodePstMessage(buildNested(8))).not.toBeNull();
    expect(decodePstMessage(buildNested(9))).toBeNull();
  });
});

describe("PST scalar property decoders", () => {
  test("pstInteger round-trips every 32-bit signed integer including non-zero byteOffset subarrays", async () => {
    await assertProperty(
      "pstInteger round-trips every 32-bit signed integer including non-zero byteOffset subarrays",
      fc.property(
        fc.integer({ min: -2_147_483_648, max: 2_147_483_647 }),
        fc.integer({ min: 0, max: 7 }),
        (value, offset) => {
          const backing = new Uint8Array(offset + 4);
          new DataView(backing.buffer).setInt32(offset, value, true);
          const slice = backing.subarray(offset, offset + 4);
          const found = [
            { id: 0x0e_07, type: PST_PROPERTY_TYPE.integer32, bytes: slice },
          ];
          expect(pstInteger(found, 0x0e_07)).toBe(value);
          expect(pstInteger(found, 0x0e_08)).toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  test("pstTime round-trips millisecond timestamps through Windows FILETIME ticks", async () => {
    const FILETIME_UNIX_EPOCH_TICKS = 116_444_736_000_000_000n;
    await assertProperty(
      "pstTime round-trips millisecond timestamps through Windows FILETIME ticks",
      fc.property(fc.integer({ min: 0, max: 4_102_444_800_000 }), (epochMs) => {
        const ticks = FILETIME_UNIX_EPOCH_TICKS + BigInt(epochMs) * 10_000n;
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigUint64(0, ticks, true);

        const found = [{ id: 0x0e_06, type: PST_PROPERTY_TYPE.time, bytes }];
        const decoded = pstTime(found, 0x0e_06);
        expect(decoded?.getTime()).toBe(epochMs);
      }),
      { numRuns: 300 },
    );
  });
});
