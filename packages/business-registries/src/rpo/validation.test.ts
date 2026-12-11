import { describe, expect, test } from "bun:test";

import { validateIco } from "../orsr/validation.js";
import { isIcoShape, normalizeIco } from "./validation.js";

describe("isIcoShape", () => {
  test("accepts eight digits after stripping separators", () => {
    expect(normalizeIco("98 004-310")).toBe("98004310");
    expect(isIcoShape("98 004 310")).toBe(true);
    expect(isIcoShape("00397865")).toBe(true);
  });

  test("accepts registered IČOs that fail the MOD-11 check", () => {
    expect(validateIco("11111111")).toBe(false);
    expect(isIcoShape("11111111")).toBe(true);
  });

  test("rejects other lengths and non-digits", () => {
    for (const input of ["9800431", "980043100", "abcdefgh", ""]) {
      expect(isIcoShape(input)).toBe(false);
    }
  });
});
