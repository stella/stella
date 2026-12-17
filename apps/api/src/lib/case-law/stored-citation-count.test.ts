import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  storedCitationCountOf,
  storedCitationCountSchema,
} from "@/api/lib/case-law/stored-citation-count";

describe("the stored citation count", () => {
  test.each([
    { stored: null, read: "not_counted" },
    { stored: 0, read: 0 },
    { stored: 17, read: 17 },
  ] as const)("$stored reads as $read", ({ stored, read }) => {
    expect(storedCitationCountOf(stored)).toBe(read);
    expect(v.is(storedCitationCountSchema, read)).toBe(true);
  });

  test("a value the column cannot hold is never taken for a count", () => {
    for (const value of [undefined, "17", "not_counted"]) {
      expect(() => storedCitationCountOf(value)).toThrow(
        "A decision row was read without its citation count",
      );
    }
  });
});
