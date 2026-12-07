import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import { adHocFileDeliveries } from "@/api/lib/file-delivery/identity";

const legacyBytes = v.string();
const legacyShape = v.strictObject({
  status: v.literal("available"),
  ...fileDeliverySchema.entries,
});
const identity = {
  delivery: fileDeliverySchema,
  legacy: new Set<unknown>([legacyBytes, legacyShape]),
};
const census = (schema: v.GenericSchema) =>
  adHocFileDeliveries(schema, identity, "tool");

describe("adHocFileDeliveries", () => {
  test("the shared schema, wherever it sits, is a delivery", () => {
    expect(
      census(
        v.strictObject({
          download: fileDeliverySchema,
          files: v.array(v.nullable(fileDeliverySchema)),
          byKind: v.record(v.string(), v.optional(fileDeliverySchema)),
          result: v.variant("status", [
            v.strictObject({
              status: v.literal("done"),
              download: fileDeliverySchema,
            }),
            v.strictObject({
              status: v.literal("failed"),
              message: v.string(),
            }),
          ]),
        }),
      ),
    ).toEqual([]);
  });

  test("a copy, a spread or a pick of it is a shape of its own", () => {
    expect(
      census(
        v.strictObject({
          spread: v.strictObject({
            status: v.literal("ready"),
            ...fileDeliverySchema.entries,
          }),
          picked: v.array(
            v.pick(fileDeliverySchema, ["fileName", "downloadUrl"]),
          ),
          nested: v.union([
            v.string(),
            v.lazy(() =>
              v.strictObject({
                file: v.strictObject({
                  contentType: v.string(),
                  sizeBytes: v.number(),
                }),
              }),
            ),
          ]),
        }),
      ),
    ).toEqual([
      "tool.spread (contentType, sizeBytes, sha256, downloadUrl, expiresAt)",
      "tool.picked[] (downloadUrl)",
      "tool.nested.file (contentType, sizeBytes)",
    ]);
  });

  test("a link or inline bytes alone is a file; one shared key is not", () => {
    expect(
      census(
        v.strictObject({
          link: v.strictObject({ presignedUrl: v.string() }),
          bytes: v.strictObject({ docxBase64: v.string() }),
          snake: v.strictObject({ download_url: v.string() }),
          layout: v.strictObject({ sha256: v.string(), kind: v.string() }),
          upload: v.strictObject({ url: v.string(), expiresAt: v.string() }),
        }),
      ),
    ).toEqual([
      "tool.link (presignedUrl)",
      "tool.bytes (docxBase64)",
      "tool.snake (download_url)",
    ]);
  });

  test("an earlier shape kept for one release is excused, as is its spread entry", () => {
    expect(
      census(
        v.strictObject({
          download: v.variant("status", [
            legacyShape,
            v.strictObject({ status: v.literal("none") }),
          ]),
          docxBase64: legacyBytes,
        }),
      ),
    ).toEqual([]);
    expect(census(v.strictObject({ docxBase64: v.string() }))).toEqual([
      "tool (docxBase64)",
    ]);
  });

  test("a schema a pipe runs, and an intersection split across objects, are read", () => {
    expect(
      census(
        v.strictObject({
          parsed: v.pipe(
            v.string(),
            v.parseJson(),
            v.strictObject({ downloadUrl: v.string() }),
          ),
          split: v.intersect([
            v.object({ contentType: v.string() }),
            v.object({ sizeBytes: v.number() }),
          ]),
          whole: v.intersect([
            v.object({ downloadUrl: v.string() }),
            v.object({ note: v.string() }),
          ]),
        }),
      ),
    ).toEqual([
      "tool.parsed (downloadUrl)",
      "tool.split (contentType, sizeBytes)",
      "tool.whole (downloadUrl)",
    ]);
  });

  test("a schema kind it cannot read stops the census", () => {
    const unknownKind: v.GenericSchema = { ...v.string(), type: "brand_new" };
    expect(() => census(v.strictObject({ value: unknownKind }))).toThrow(
      "cannot read a brand_new schema",
    );
  });
});
