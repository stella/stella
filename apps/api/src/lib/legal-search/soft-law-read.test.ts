import { describe, expect, test } from "bun:test";

import { encodePaginationCursor } from "@/api/lib/pagination";

import {
  decodeSoftLawCursor,
  encodeSoftLawCursor,
  SOFT_LAW_CURSOR_MAX_CHARS,
} from "./soft-law-read";
import {
  SOFT_LAW_AUTHORITIES,
  SOFT_LAW_AUTHORITY_MAX_CHARS,
  SOFT_LAW_AUTHORITY_PATTERN,
} from "./soft-law-types";

describe("soft-law authority names", () => {
  test("every authority a filter can name fits the filter's grammar", () => {
    const names = Object.keys(SOFT_LAW_AUTHORITIES);
    expect(names.length).toBeGreaterThan(0);
    expect(
      names.filter(
        (name) =>
          name.length > SOFT_LAW_AUTHORITY_MAX_CHARS ||
          !SOFT_LAW_AUTHORITY_PATTERN.test(name),
      ),
    ).toEqual([]);
  });
});

describe("soft-law search cursor", () => {
  test("round-trips an offset the search can issue", () => {
    for (const offset of [0, 20, 1000]) {
      const cursor = encodeSoftLawCursor(offset);
      expect(cursor.length).toBeLessThanOrEqual(SOFT_LAW_CURSOR_MAX_CHARS);
      expect(decodeSoftLawCursor(cursor)).toBe(offset);
    }
  });

  test("refuses a value it did not issue or an offset past the bound", () => {
    for (const value of [
      "",
      "20",
      "start",
      encodePaginationCursor([-1]),
      encodePaginationCursor([1.5]),
      encodePaginationCursor([1001]),
      encodePaginationCursor(["20"]),
    ]) {
      expect(decodeSoftLawCursor(value)).toBeNull();
    }
  });
});
