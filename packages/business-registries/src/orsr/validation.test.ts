import { describe, expect, test } from "bun:test";

import { normalizeIco, validateIco } from "./validation.js";

describe("normalizeIco", () => {
  test("strips spaces and dashes", () => {
    expect(normalizeIco(" 98 004 310 ")).toBe("98004310");
    expect(normalizeIco("98-004-310")).toBe("98004310");
  });
});

describe("validateIco", () => {
  test("accepts known-valid Slovak IČOs", () => {
    // Synthetic, registered to no one
    expect(validateIco("98004310")).toBe(true);
    // VOLKSWAGEN SLOVAKIA, a.s.
    expect(validateIco("35757442")).toBe(true);
    // Slovak Telekom, a.s.
    expect(validateIco("35763469")).toBe(true);
  });

  test("rejects wrong-length / non-digit inputs", () => {
    expect(validateIco("9800431")).toBe(false);
    expect(validateIco("980043100")).toBe(false);
    expect(validateIco("abcdefgh")).toBe(false);
    expect(validateIco("")).toBe(false);
  });

  test("rejects bad MOD-11 checksums", () => {
    // 98004310 is valid; bump the last digit.
    expect(validateIco("98004311")).toBe(false);
    expect(validateIco("98004319")).toBe(false);
  });
});
