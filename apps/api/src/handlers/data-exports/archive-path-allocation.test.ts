import { expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  ArchivePathAllocator,
  sanitizeArchiveSegment,
  withSegmentSuffix,
} from "@/api/handlers/data-exports/archive-paths";
import {
  DATA_EXPORT_ARCHIVE_PATH_MAX_BYTES,
  DATA_EXPORT_ARCHIVE_SEGMENT_MAX_BYTES,
} from "@/api/lib/data-export/manifest-values";
import * as keys from "@/api/lib/files/archive-path-key";
import { utf8ByteLength } from "@/api/lib/json-schema/utf8-byte-length";

// Reference search starts at 2 every time, including after a reservation.
const referenceAllocator = () => {
  const taken = new Set<string>();
  return {
    reserve(path: string) {
      taken.add(keys.archivePathKey(path));
      return path;
    },
    allocate(directory: string, name: string) {
      const segment = sanitizeArchiveSegment(name);
      const limit =
        DATA_EXPORT_ARCHIVE_PATH_MAX_BYTES -
        DATA_EXPORT_ARCHIVE_SEGMENT_MAX_BYTES -
        1;
      const parts = directory ? directory.split("/") : [];
      while (utf8ByteLength(parts.join("/")) > limit) {
        parts.pop();
      }
      const prefix = parts.length ? `${parts.join("/")}/` : "";
      const first = prefix + segment;
      if (!taken.has(keys.archivePathKey(first))) {
        return this.reserve(first);
      }
      for (let n = 2; ; n++) {
        const candidate = prefix + withSegmentSuffix(segment, ` (${n})`);
        if (!taken.has(keys.archivePathKey(candidate))) {
          return this.reserve(candidate);
        }
      }
    },
  };
};

test("mixed archive allocations match a fresh suffix search", async () => {
  const deep = `dir${`/${"x".repeat(240)}`.repeat(17)}`;
  const names = [
    "Ž.pdf",
    "ž.pdf",
    "Z\u030c.pdf",
    "Ž (2).pdf",
    `${"Ž".repeat(220)}.pdf`,
  ];
  await assertProperty(
    "mixed archive allocations match a fresh suffix search",
    fc.property(
      fc.array(
        fc.tuple(
          fc.constantFrom("dir", deep, `${deep}/child`),
          fc.constantFrom(...names),
        ),
        { minLength: 5, maxLength: 25 },
      ),
      (sequence) => {
        const run = (
          allocator: Pick<ArchivePathAllocator, "allocate" | "reserve">,
        ) => {
          // These fold alike, but only the ASCII extension fits in 32 bytes.
          const ascii = `file.${"s".repeat(31)}`;
          const wide = `file.ſ${"s".repeat(30)}`;
          return [
            allocator.allocate("dir", ascii),
            allocator.allocate("dir", ascii),
            allocator.allocate("dir", wide),
            allocator.allocate("dir", "Ž.pdf"),
            allocator.allocate("dir", "Ž.pdf"),
            allocator.reserve("dir/Ž (3).pdf"),
            allocator.allocate("dir", "Ž.pdf"),
            ...sequence.map(([directory, name]) =>
              allocator.allocate(directory, name),
            ),
          ];
        };
        expect(run(new ArchivePathAllocator())).toEqual(
          run(referenceAllocator()),
        );
      },
    ),
  );
});

test("repeated names need one key per first path and one per collision", () => {
  const allocator = new ArchivePathAllocator();
  const key = spyOn(keys, "archivePathKey");
  try {
    const count = 100;
    for (let i = 0; i < count; i++) {
      allocator.allocate("dir", "report.pdf");
    }
    expect(key).toHaveBeenCalledTimes(2 * count - 1);
  } finally {
    key.mockRestore();
  }
});
