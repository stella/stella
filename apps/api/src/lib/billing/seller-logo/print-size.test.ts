import { describe, expect, test } from "bun:test";

import { SELLER_LOGO_PRINT, sellerLogoPrintSize } from "./print-size";

// From a tall mark to a banner well past the width cap, in small steps.
const RATIOS = Array.from({ length: 400 }, (_, index) => 0.2 + index * 0.05);
const EPSILON = 1e-9;

describe("a seller logo's printed size", () => {
  test("keeps the logo's proportions inside the printed box", () => {
    for (const ratio of RATIOS) {
      const { widthMm, heightMm } = sellerLogoPrintSize({
        widthPx: ratio * 1000,
        heightPx: 1000,
      });
      expect(widthMm / heightMm).toBeCloseTo(ratio, 9);
      expect(widthMm).toBeLessThanOrEqual(
        SELLER_LOGO_PRINT.maxWidthMm + EPSILON,
      );
      expect(heightMm).toBeLessThanOrEqual(
        SELLER_LOGO_PRINT.maxHeightMm + EPSILON,
      );
      // Only the width cap takes a logo under the minimum height.
      if (heightMm < SELLER_LOGO_PRINT.minHeightMm - EPSILON) {
        expect(widthMm).toBeCloseTo(SELLER_LOGO_PRINT.maxWidthMm, 9);
      }
    }
  });

  test("a wider logo is never taller, and never narrower", () => {
    const sizes = RATIOS.map((ratio) =>
      sellerLogoPrintSize({ widthPx: ratio * 1000, heightPx: 1000 }),
    );
    for (const [index, size] of sizes.entries()) {
      const wider = sizes[index + 1];
      if (wider === undefined) {
        continue;
      }
      expect(wider.heightMm).toBeLessThanOrEqual(size.heightMm + EPSILON);
      expect(wider.widthMm).toBeGreaterThanOrEqual(size.widthMm - EPSILON);
    }
  });

  test("between the caps, every logo prints the same inked area", () => {
    for (const ratio of [2, 3, 4, 5]) {
      const { widthMm, heightMm } = sellerLogoPrintSize({
        widthPx: ratio * 100,
        heightPx: 100,
      });
      expect(widthMm * heightMm).toBeCloseTo(SELLER_LOGO_PRINT.areaMm2, 6);
    }
  });

  test("depends only on the proportions, not the pixel count", () => {
    expect(sellerLogoPrintSize({ widthPx: 300, heightPx: 100 })).toEqual(
      sellerLogoPrintSize({ widthPx: 1200, heightPx: 400 }),
    );
  });
});
