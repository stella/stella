import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  decodeSpecificationBytes,
  parseSpecification,
  REQUEST_SCHEMA_SOURCES,
  sidecarPath,
} from "./provider-request-schemas";

const SPEC_TEXT = JSON.stringify({ openapi: "3.1.0", paths: {} });

describe("decodeSpecificationBytes", () => {
  test("decompresses a gzip download into the specification it holds", () => {
    const compressed = Bun.gzipSync(new TextEncoder().encode(SPEC_TEXT));
    expect(
      parseSpecification(decodeSpecificationBytes(compressed, "gzip")),
    ).toEqual({ openapi: "3.1.0", paths: {} });
  });

  test("reads an uncompressed download as is", () => {
    expect(
      decodeSpecificationBytes(new TextEncoder().encode(SPEC_TEXT), undefined),
    ).toBe(SPEC_TEXT);
  });

  test("refuses a download that is not the gzip its source states", () => {
    expect(() =>
      decodeSpecificationBytes(new TextEncoder().encode(SPEC_TEXT), "gzip"),
    ).toThrow("The download is not gzip-compressed");
  });
});

describe("committed sidecars", () => {
  // A source declaration changed without a refresh leaves the vendored
  // schema describing a specification the script no longer reads; only the
  // scheduled check would notice, days later.
  for (const source of REQUEST_SCHEMA_SOURCES) {
    test(`${source.id} records the source the script declares`, () => {
      const sidecar: unknown = JSON.parse(
        readFileSync(sidecarPath(source.id), "utf-8"),
      );
      expect(sidecar).toMatchObject({
        label: source.label,
        selection: source.selection,
        source: { url: source.url },
      });
      expect(
        typeof sidecar === "object" && sidecar !== null && "notes" in sidecar
          ? sidecar.notes
          : undefined,
      ).toEqual("notes" in source ? source.notes : undefined);
    });
  }
});
