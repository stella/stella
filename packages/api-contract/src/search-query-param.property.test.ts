import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  clampSearchQueryParam,
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_PARAM_MAX_BYTES,
} from "./limits";

// The bounds a URL search parameter is validated against, as valibot checks
// them: UTF-16 units and UTF-8 bytes.
const searchQueryParam = v.pipe(
  v.string(),
  v.maxLength(SEARCH_QUERY_MAX_LENGTH),
  v.maxBytes(SEARCH_QUERY_PARAM_MAX_BYTES),
);

const text = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 700 }),
  fc.string({ unit: "binary", maxLength: 700 }),
  fc.string({ unit: "grapheme-ascii", maxLength: 700 }),
);

describe("clampSearchQueryParam", () => {
  test("keeps a query that fits whole", () => {
    expect(clampSearchQueryParam("smlouva o dílo")).toBe("smlouva o dílo");
  });

  test("cuts accented text at the byte bound without splitting a character", () => {
    const clamped = clampSearchQueryParam("ž".repeat(SEARCH_QUERY_MAX_LENGTH));
    expect(clamped).toBe("ž".repeat(SEARCH_QUERY_PARAM_MAX_BYTES / 2));
  });

  test("never splits a character at the unit bound", () => {
    const straddling = `${"a".repeat(SEARCH_QUERY_MAX_LENGTH - 1)}\u{1F600}`;
    expect(clampSearchQueryParam(straddling, SEARCH_QUERY_MAX_LENGTH * 4)).toBe(
      "a".repeat(SEARCH_QUERY_MAX_LENGTH - 1),
    );
  });

  test("the clamp is the longest valid prefix of any text", async () => {
    await assertProperty(
      "the clamp is the longest valid prefix of any text",
      fc.property(text, (input) => {
        const clamped = clampSearchQueryParam(input);
        expect(input.startsWith(clamped)).toBe(true);
        expect(v.is(searchQueryParam, clamped)).toBe(true);
        // The next whole character after the clamp, a lone surrogate included.
        const nextCodePoint = input.codePointAt(clamped.length);
        if (nextCodePoint !== undefined) {
          const next = String.fromCodePoint(nextCodePoint);
          expect(v.is(searchQueryParam, clamped + next)).toBe(false);
        }
      }),
      {},
    );
  });
});
