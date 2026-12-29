import { expect, expectTypeOf, test } from "bun:test";
import * as fc from "fast-check";

import { ZipArchive } from "@stll/docx-core/zip";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  type DocxArchive,
  DocxArchiveError,
  loadDocx,
  loadDocxArchive,
} from "./archive";

const part = fc.record({
  path: fc
    .integer({ min: 0, max: 10_000 })
    .map((id) => `word/parts/part-${id}.bin`),
  bytes: fc.uint8Array({ maxLength: 512 }),
});
const parts = fc.uniqueArray(part, {
  selector: ({ path }) => path,
  maxLength: 12,
});
const buildZip = async (
  entries: { path: string; bytes: Uint8Array }[],
): Promise<ArrayBuffer> => {
  const zip = new ZipArchive();
  for (const { path, bytes } of entries) {
    zip.set(path, bytes);
  }
  return (await zip.generate({ compression: "store" })).buffer;
};

const expectArchiveError = async (promise: Promise<unknown>): Promise<void> => {
  const result = await Promise.allSettled([promise]);
  const outcome = result.at(0);
  expect(outcome?.status).toBe("rejected");
  if (outcome?.status === "rejected") {
    expect(outcome.reason).toBeInstanceOf(DocxArchiveError);
    expect(outcome.reason).toMatchObject({ _tag: "DocxArchiveError" });
  }
};

test(
  "archive repacking preserves every part",
  async () => {
    await assertProperty(
      "archive repacking preserves every part",
      fc.asyncProperty(
        parts,
        fc.string({ maxLength: 256 }),
        async (entries, text) => {
          const zip = await loadDocx(await buildZip(entries));
          zip.set("word/document.xml", text);
          const first = await loadDocx(await zip.generate());
          const second = await loadDocx(await first.generate());
          expect(second.paths().toSorted()).toEqual(first.paths().toSorted());
          for (const { path, bytes } of entries) {
            const binary = await second.entry(path)?.arrayBuffer();
            expect(binary).not.toBeNull();
            expect(new Uint8Array(binary ?? new ArrayBuffer(0))).toEqual(bytes);
          }
          expect(await second.entry("word/document.xml")?.text()).toBe(text);
          expect(second.entry("word/missing.xml") ?? null).toBeNull();
        },
      ),
      { numRuns: 30 },
    );
  },
  propertyTestTimeout(10_000),
);

test(
  "archive loading applies configured budgets",
  async () => {
    await assertProperty(
      "archive loading applies configured budgets",
      fc.asyncProperty(
        fc.integer({ min: 1, max: 24 }),
        fc.integer({ min: 1, max: 128 }),
        async (count, length) => {
          const buffer = await buildZip(
            Array.from({ length: count }, (_, id) => ({
              path: `part-${id}.bin`,
              bytes: new Uint8Array(length),
            })),
          );
          await expectArchiveError(loadDocx(buffer, { maxEntries: count - 1 }));
          await expectArchiveError(
            loadDocx(buffer, { maxEntryBytes: length - 1 }),
          );
          await expectArchiveError(
            loadDocx(buffer, { maxTotalBytes: count * length - 1 }),
          );
          const archive = await loadDocxArchive(buffer, {
            maxEntries: count,
            maxEntryBytes: length,
            maxTotalBytes: count * length,
          });
          const reads = await Promise.allSettled(
            Array.from(
              { length: count + 1 },
              async () => await archive.readEntryUint8("part-0.bin"),
            ),
          );
          expect(
            reads.slice(0, count).every(({ status }) => status === "fulfilled"),
          ).toBe(true);
          const last = reads.at(-1);
          expect(last?.status).toBe("rejected");
          if (last?.status === "rejected") {
            expect(last.reason).toBeInstanceOf(DocxArchiveError);
          }
        },
      ),
      { numRuns: 20 },
    );
  },
  propertyTestTimeout(10_000),
);

test(
  "archive loading supports representative part counts",
  async () => {
    const buffer = await buildZip(
      Array.from({ length: 4000 }, (_, id) => ({
        path: `word/part-${id}.bin`,
        bytes: new Uint8Array([id % 256]),
      })),
    );
    const zip = await loadDocx(buffer);
    expect(zip.paths()).toHaveLength(4000);
    expect(
      new Uint8Array(
        (await zip.entry("word/part-3999.bin")?.arrayBuffer()) ??
          new ArrayBuffer(0),
      ),
    ).toEqual(new Uint8Array([3999 % 256]));
  },
  propertyTestTimeout(15_000),
);

test(
  "archive loading supports representative part sizes",
  async () => {
    const image = new Uint8Array(8 * 1024 * 1024).fill(73);
    const buffer = await buildZip(
      Array.from({ length: 3 }, (_, id) => ({
        path: `word/media/image-${id}.bin`,
        bytes: image,
      })),
    );
    const zip = await loadDocx(buffer, {
      maxEntryBytes: 9 * 1024 * 1024,
      maxTotalBytes: 25 * 1024 * 1024,
    });
    for (let id = 0; id < 3; id++) {
      const content = await zip
        .entry(`word/media/image-${id}.bin`)
        ?.arrayBuffer();
      expect(content?.byteLength).toBe(image.length);
      const bytes = new Uint8Array(content ?? new ArrayBuffer(0));
      expect(bytes.at(0)).toBe(73);
      expect(bytes.at(-1)).toBe(73);
    }
  },
  propertyTestTimeout(15_000),
);

test("rejects archives whose end records are ambiguous", async () => {
  const zip = new ZipArchive();
  zip.set("part.txt", "text");
  const generated = await zip.generate({ compression: "store" });
  const bytes = new Uint8Array(generated.length + 4);
  bytes.set(generated);
  new DataView(bytes.buffer).setUint16(generated.length - 2, 4, true);
  bytes.set([80, 75, 5, 6], generated.length);
  await expectArchiveError(loadDocx(bytes));
});

test("bounded reads apply entry limits to replacements", async () => {
  const archive = await loadDocxArchive(await buildZip([]), {
    maxEntryBytes: 4,
    maxTotalBytes: 16,
  });
  archive.zip.set("part.txt", "replacement");
  expect(await rejectionOf(archive.readEntryString("part.txt"))).toMatchObject({
    _tag: "DocxArchiveError",
    reason: "entry-too-large",
  });
});

test("archive budgets require nonnegative safe integers", async () => {
  const buffer = await buildZip([]);
  for (const limit of [
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    for (const key of [
      "maxEntries",
      "maxEntryBytes",
      "maxTotalBytes",
    ] as const) {
      expect(
        await rejectionOf(loadDocx(buffer, { [key]: limit })),
      ).toMatchObject({
        _tag: "DocxArchiveError",
        reason: "load-failed",
      });
    }
  }
});

test(
  "arbitrary bytes reject cleanly with DocxArchiveError",
  async () => {
    const hostileBytes = fc.oneof(
      fc.uint8Array({ maxLength: 1024 }),
      fc
        .tuple(
          fc.constantFrom(
            new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
            new Uint8Array([0x50, 0x4b, 0x05, 0x06]),
            new Uint8Array([0x50, 0x4b, 0x01, 0x02]),
          ),
          fc.uint8Array({ maxLength: 512 }),
        )
        .map(([prefix, body]) => {
          const out = new Uint8Array(prefix.length + body.length);
          out.set(prefix, 0);
          out.set(body, prefix.length);
          return out;
        }),
    );

    await assertProperty(
      "arbitrary bytes reject cleanly with DocxArchiveError",
      fc.asyncProperty(hostileBytes, async (bytes) => {
        await expectArchiveError(loadDocx(bytes));
      }),
      { numRuns: 100 },
    );
  },
  propertyTestTimeout(10_000),
);

test(
  "every truncation of a valid archive rejects cleanly with DocxArchiveError",
  async () => {
    const valid = new Uint8Array(
      await buildZip([
        {
          path: "word/document.xml",
          bytes: new TextEncoder().encode("<w:document/>"),
        },
        {
          path: "_rels/.rels",
          bytes: new TextEncoder().encode("<Relationships/>"),
        },
      ]),
    );

    await assertProperty(
      "every truncation of a valid archive rejects cleanly with DocxArchiveError",
      fc.asyncProperty(
        fc.integer({ min: 0, max: valid.length - 1 }),
        async (cut) => {
          await expectArchiveError(loadDocx(valid.subarray(0, cut)));
        },
      ),
      { numRuns: 100 },
    );
  },
  propertyTestTimeout(10_000),
);

test(
  "mutated archive headers and declared sizes stay bounded or reject with DocxArchiveError",
  async () => {
    const valid = new Uint8Array(
      await buildZip([
        {
          path: "word/document.xml",
          bytes: new TextEncoder().encode("<w:document><w:body/></w:document>"),
        },
        {
          path: "word/styles.xml",
          bytes: new TextEncoder().encode("<w:styles/>"),
        },
      ]),
    );

    const mutationArb = fc.array(
      fc.record({
        offset: fc.integer({ min: 0, max: valid.length - 1 }),
        patch: fc.constantFrom(
          new Uint8Array([0x00]),
          new Uint8Array([0xff]),
          new Uint8Array([0xff, 0xff, 0xff, 0xff]),
          new Uint8Array([0x00, 0x00, 0x00, 0x00]),
        ),
      }),
      { minLength: 1, maxLength: 6 },
    );

    const limits = {
      maxEntries: 16,
      maxEntryBytes: 4096,
      maxTotalBytes: 8192,
    };

    await assertProperty(
      "mutated archive headers and declared sizes stay bounded or reject with DocxArchiveError",
      fc.asyncProperty(mutationArb, async (mutations) => {
        const mutated = new Uint8Array(valid);
        for (const { offset, patch } of mutations) {
          for (
            let i = 0;
            i < patch.length && offset + i < mutated.length;
            i++
          ) {
            const byte = patch.at(i);
            if (byte !== undefined) {
              mutated[offset + i] = byte;
            }
          }
        }

        const loaded = await Promise.allSettled([
          loadDocxArchive(mutated, limits),
        ]);
        const outcome = loaded.at(0);
        if (outcome?.status === "rejected") {
          expect(outcome.reason).toBeInstanceOf(DocxArchiveError);
          return;
        }
        if (outcome?.status === "fulfilled") {
          const archive = outcome.value;
          expect(archive.zip.paths().length).toBeLessThanOrEqual(
            limits.maxEntries,
          );
          let totalRead = 0;
          for (const path of archive.zip.paths()) {
            const read = await Promise.allSettled([
              archive.readEntryUint8(path),
            ]);
            const entryOutcome = read.at(0);
            if (entryOutcome?.status === "rejected") {
              expect(entryOutcome.reason).toBeInstanceOf(DocxArchiveError);
            } else if (entryOutcome?.status === "fulfilled") {
              const bytes = entryOutcome.value;
              if (bytes !== null) {
                expect(bytes.byteLength).toBeLessThanOrEqual(
                  limits.maxEntryBytes,
                );
                totalRead += bytes.byteLength;
              }
            }
          }
          expect(totalRead).toBeLessThanOrEqual(limits.maxTotalBytes);
        }
      }),
      { numRuns: 100 },
    );
  },
  propertyTestTimeout(10_000),
);

test("archive access reflects the validation mode even when supplied at runtime", async () => {
  const buffer = await buildZip([
    { path: "word/document.xml", bytes: new Uint8Array([42]) },
  ]);
  const defaults = await loadDocxArchive(buffer);
  const limited = await loadDocxArchive(buffer, { maxEntries: 1 });
  const eager = await loadDocxArchive(buffer, { entryValidation: "on-open" });
  const deferred = await loadDocxArchive(buffer, {
    entryValidation: "on-read",
  });
  expectTypeOf(defaults).toEqualTypeOf<DocxArchive>();
  expectTypeOf(limited).toEqualTypeOf<DocxArchive>();
  expectTypeOf(eager).toEqualTypeOf<DocxArchive>();
  expectTypeOf(deferred).toEqualTypeOf<Omit<DocxArchive, "zip">>();
  for (const archive of [defaults, limited, eager]) {
    expect(archive.zip).toBeInstanceOf(ZipArchive);
  }
  expect("zip" in deferred).toBe(false);

  for (const entryValidation of ["on-open", "on-read"] as const) {
    // A named options object with a shared limit is structurally assignable
    // to ArchiveOptions even when its validation mode is still unknown.
    const options = { maxEntries: 1, entryValidation };
    const archive = await loadDocxArchive(buffer, options);
    expectTypeOf(archive).toEqualTypeOf<DocxArchive | typeof deferred>();
    expect("zip" in archive).toBe(entryValidation === "on-open");
    expect(await archive.readEntryUint8("word/document.xml")).toEqual(
      new Uint8Array([42]),
    );
  }
});

test("on-read validation keeps archive limits and isolates entry checksums", async () => {
  const zip = new ZipArchive();
  zip.set("first.txt", "first payload");
  zip.set("second.txt", "second payload");
  const bytes = await zip.generate({ compression: "store" });
  const offset = Buffer.from(bytes).indexOf("second payload");
  expect(offset).toBeGreaterThan(0);
  bytes[offset] = 0;
  await expectArchiveError(loadDocxArchive(bytes));
  await expectArchiveError(
    loadDocxArchive(bytes, { entryValidation: "on-read", maxEntries: 1 }),
  );
  const archive = await loadDocxArchive(bytes, {
    entryValidation: "on-read",
    maxTotalBytes: 27,
  });
  expect(
    await rejectionOf(archive.readEntryString("second.txt")),
  ).toMatchObject({ _tag: "DocxArchiveError" });
  expect(
    await rejectionOf(archive.readEntryString("second.txt")),
  ).toMatchObject({ reason: "total-too-large" });
  expect(await archive.readEntryString("first.txt")).toBe("first payload");
  expect(await rejectionOf(archive.readEntryString("first.txt"))).toMatchObject(
    { reason: "total-too-large" },
  );
});

test("on-read limits isolate an oversized entry without exposing an unmetered archive", async () => {
  const zip = new ZipArchive();
  zip.set("large.txt", "oversized");
  zip.set("small.txt", "good");
  const bytes = await zip.generate({ compression: "store" });
  const limits = { maxEntryBytes: 4, maxTotalBytes: 4 };
  await expectArchiveError(loadDocxArchive(bytes, limits));
  const reader = await loadDocxArchive(bytes, {
    ...limits,
    entryValidation: "on-read",
  });
  expect("zip" in reader).toBe(false);
  expect(await rejectionOf(reader.readEntryString("large.txt"))).toMatchObject({
    reason: "entry-too-large",
  });
  expect(await reader.readEntryString("small.txt")).toBe("good");
  expect(await rejectionOf(reader.readEntryUint8("small.txt"))).toMatchObject({
    reason: "total-too-large",
  });
});

test("on-read accounting charges even an empty member with a failed checksum", async () => {
  const zip = new ZipArchive();
  zip.set("empty.txt", "");
  const bytes = await zip.generate({ compression: "store" });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // A single stored entry has its CRC in both the local and central records.
  const central = view.getUint32(bytes.length - 6, true);
  view.setUint32(14, 1, true);
  view.setUint32(central + 16, 1, true);
  const reader = await loadDocxArchive(bytes, {
    entryValidation: "on-read",
    maxTotalBytes: 1,
  });
  expect(await rejectionOf(reader.readEntryString("empty.txt"))).toMatchObject({
    reason: "load-failed",
  });
  expect(await rejectionOf(reader.readEntryString("empty.txt"))).toMatchObject({
    reason: "total-too-large",
  });
});

test("independent archive ratio checks isolate the compressed member before inflation", async () => {
  const zip = new ZipArchive();
  zip.set("large.xml", "X".repeat(4 * 1024 * 1024 + 1));
  zip.set("small.xml", "<ok/>");
  const bytes = await zip.generate({ compression: "deflate" });
  await expectArchiveError(loadDocxArchive(bytes));
  const reader = await loadDocxArchive(bytes, { entryValidation: "on-read" });
  expect(await rejectionOf(reader.readEntryUint8("large.xml"))).toMatchObject({
    reason: "compression-ratio-exceeded",
  });
  expect(await reader.readEntryString("small.xml")).toBe("<ok/>");
});
