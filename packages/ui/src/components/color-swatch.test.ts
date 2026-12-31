import { describe, expect, test } from "bun:test";

import { hexToRgb, isLightHex } from "./color-swatch";

describe("hexToRgb", () => {
  test("reads each channel in either case", () => {
    expect(hexToRgb("0A7bfF")).toEqual({ r: 10, g: 123, b: 255 });
    expect(hexToRgb("000000")).toEqual({ r: 0, g: 0, b: 0 });
  });

  test("reads anything but six hex digits as black", () => {
    for (const value of ["", "fff", "#ffffff", "12345g", "var(--x)"]) {
      expect(hexToRgb(value)).toEqual({ r: 0, g: 0, b: 0 });
      expect(isLightHex(value)).toBe(false);
    }
  });
});

test("only near-white colours need a border", () => {
  expect(isLightHex("FFFFFF")).toBe(true);
  expect(isLightHex("8E8E93")).toBe(false);
});
