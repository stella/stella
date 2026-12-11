import { describe, expect, test } from "bun:test";

import { normalizeIco, validateIco } from "./validation.js";

describe("validateIco", () => {
  test("valid IČO passes checksum", () => {
    expect(validateIco("99000024")).toBe(true);
    expect(validateIco("00001236")).toBe(true);
    expect(validateIco("99000008")).toBe(true);
    expect(validateIco("99000032")).toBe(true);
  });

  test("accepts IČO with spaces", () => {
    expect(validateIco("990 00 024")).toBe(true);
  });

  test("rejects short input (missing leading zeros)", () => {
    expect(validateIco("1236")).toBe(false);
  });

  test("rejects invalid checksum", () => {
    expect(validateIco("99000025")).toBe(false);
    expect(validateIco("12345678")).toBe(false);
  });

  test("rejects too-long input", () => {
    expect(validateIco("123456789")).toBe(false);
  });

  test("rejects non-numeric input", () => {
    expect(validateIco("ABCDEFGH")).toBe(false);
    expect(validateIco("")).toBe(false);
  });
});

describe("normalizeIco", () => {
  test("strips spaces", () => {
    expect(normalizeIco("990 00 024")).toBe("99000024");
  });

  test("strips dashes", () => {
    expect(normalizeIco("990-00-024")).toBe("99000024");
  });

  test("leaves 8-digit IČO unchanged", () => {
    expect(normalizeIco("99000024")).toBe("99000024");
  });
});
