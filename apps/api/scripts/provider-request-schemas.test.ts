import { describe, expect, test } from "bun:test";

import {
  decodeSpecificationBytes,
  parseSpecification,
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
