import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_PARAM_MAX_BYTES,
} from "./limits";
import { clampMemorySearch, MEMORY_SEARCH_MAX_CHARS } from "./memory-search";

// The bounds the memories list checks its search against, as sent.
const memorySearchParam = v.pipe(
  v.string(),
  v.maxLength(SEARCH_QUERY_MAX_LENGTH),
  v.maxBytes(SEARCH_QUERY_PARAM_MAX_BYTES),
  v.maxLength(MEMORY_SEARCH_MAX_CHARS),
);

const text = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 500 }),
  fc.string({ unit: "binary", maxLength: 500 }),
  fc.string({ unit: "grapheme-ascii", maxLength: 500 }),
);

describe("clampMemorySearch", () => {
  test("keeps a search that fits, without the spaces around it", () => {
    expect(clampMemorySearch("  oscola citations ")).toBe("oscola citations");
  });

  test("cuts long three-byte text at the byte bound", () => {
    expect(clampMemorySearch("€".repeat(MEMORY_SEARCH_MAX_CHARS))).toBe(
      "€".repeat(Math.floor(SEARCH_QUERY_PARAM_MAX_BYTES / 3)),
    );
  });

  test("cuts long plain text at the memory search length", () => {
    expect(clampMemorySearch("a".repeat(MEMORY_SEARCH_MAX_CHARS + 50))).toBe(
      "a".repeat(MEMORY_SEARCH_MAX_CHARS),
    );
  });

  test("never splits a character at the length bound", () => {
    const straddling = `${"a".repeat(MEMORY_SEARCH_MAX_CHARS - 1)}\u{1F600}`;
    expect(clampMemorySearch(straddling)).toBe(
      "a".repeat(MEMORY_SEARCH_MAX_CHARS - 1),
    );
  });

  test("any text clamps to a trimmed prefix the list accepts", async () => {
    await assertProperty(
      "any text clamps to a trimmed prefix the list accepts",
      fc.property(text, (input) => {
        const clamped = clampMemorySearch(input);
        expect(input.trim().startsWith(clamped)).toBe(true);
        expect(clamped).toBe(clamped.trim());
        expect(v.is(memorySearchParam, clamped)).toBe(true);
        expect(clampMemorySearch(clamped)).toBe(clamped);
      }),
      {},
    );
  });
});
