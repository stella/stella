import { describe, expect, test } from "bun:test";

import { validate as validateRegon } from "@stll/stdnum/pl/regon";

import { normalizeRegon } from "./regon.js";

describe("normalizeRegon", () => {
  test.each([
    ["30251847600000", "302518476"],
    ["30972671700000", "309726717"],
    ["30075351700000", "300753517"],
    // Padding whose fourteen-digit form satisfies the check digit anyway: the
    // checksum cannot decide this, the all-zero unit segment does.
    ["30785496000000", "307854960"],
  ])("unpads the KRS-padded REGON %s", (padded, base) => {
    expect(normalizeRegon(padded)).toBe(base);
    expect(validateRegon(base).valid).toBe(true);
    expect(normalizeRegon(base)).toBe(base);
  });

  test.each([
    // Already nine digits.
    "307032560",
    // Fourteen digits carrying a real local-unit segment.
    "30251847612345",
    "30251847600017",
    // Malformed or foreign.
    "",
    "12345",
    "3025184760000",
    "302518476000000",
    "REGON302518476",
    "3025184760000a",
    " 30251847600000",
  ])("leaves %s untouched", (regon) => {
    expect(normalizeRegon(regon)).toBe(regon);
  });

  test("leaves a padded value alone when the base fails its check digit", () => {
    expect(validateRegon("302518477").valid).toBe(false);
    expect(normalizeRegon("30251847700000")).toBe("30251847700000");
  });

  test("is idempotent, and only ever drops the five-zero suffix", () => {
    for (let value = 0; value < 100_000; value += 7) {
      const base = String(value).padStart(9, "0");
      const padded = `${base}00000`;
      const once = normalizeRegon(padded);
      expect(normalizeRegon(once)).toBe(once);
      expect(once === padded || once === base).toBe(true);
      expect(once === base).toBe(validateRegon(base).valid);
    }
  });
});
