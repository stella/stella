import { describe, expect, test } from "bun:test";

import { cssPixels } from "@/components/collection-toolbar.logic";

describe("cssPixels", () => {
  test("reads a computed length in pixels", () => {
    expect(cssPixels("12px")).toBe(12);
    expect(cssPixels("-4.5px")).toBe(-4.5);
    expect(cssPixels("0px")).toBe(0);
  });

  test("reads anything that is not a pixel length as no length", () => {
    for (const value of ["", "auto", "normal", "px", "1.5em", "12"]) {
      expect(cssPixels(value)).toBe(0);
    }
  });
});
