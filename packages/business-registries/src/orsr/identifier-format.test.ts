import { describe, expect, test } from "bun:test";

import { formatOrsrIdentifierSpaced } from "./identifier-format.js";

describe("formatOrsrIdentifierSpaced", () => {
  test.each([
    ["98173529", "98 173 529"],
    ["00960683", "00 960 683"],
    ["98068741", "98 068 741"],
    ["99999999", "99 999 999"],
  ])("groups the eight-digit IČO %s as dd ddd ddd", (ico, expected) => {
    expect(formatOrsrIdentifierSpaced(ico)).toBe(expected);
    expect(formatOrsrIdentifierSpaced(expected)).toBe(expected);
  });

  test.each([
    "",
    "1234567",
    "123456789",
    "98 173 529",
    "SK98173529",
    "9817352a",
    " 98173529",
    "98173529 ",
  ])("leaves %s untouched", (identifier) => {
    expect(formatOrsrIdentifierSpaced(identifier)).toBe(identifier);
  });

  test("is idempotent over every eight-digit identifier", () => {
    for (let value = 0; value < 100_000; value += 7) {
      const ico = String(value).padStart(8, "0");
      const once = formatOrsrIdentifierSpaced(ico);
      expect(formatOrsrIdentifierSpaced(once)).toBe(once);
      expect(once.replaceAll(" ", "")).toBe(ico);
    }
  });
});
