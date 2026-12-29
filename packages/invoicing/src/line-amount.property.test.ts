import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import { calculateLineNetAmount } from "./line-amount";

const quantityPartsArb = fc.record({
  whole: fc.integer({ min: 0, max: 100_000 }),
  fraction: fc.stringMatching(/^[0-9]{0,6}$/u),
});

const formatQuantity = (whole: number, fraction: string): string =>
  fraction.length === 0 ? String(whole) : `${whole}.${fraction}`;

describe("calculateLineNetAmount invariants", () => {
  test("calculateLineNetAmount satisfies the exact half-up rational specification", async () => {
    await assertProperty(
      "calculateLineNetAmount satisfies the exact half-up rational specification",
      fc.property(
        quantityPartsArb,
        fc.integer({ min: 0, max: 10_000_000 }),
        ({ whole, fraction }, unitPrice) => {
          const quantity = formatQuantity(whole, fraction);
          const result = calculateLineNetAmount({
            quantity,
            unitPriceMinor: cents(unitPrice),
          });
          expect(result.isOk()).toBe(true);
          if (result.isOk()) {
            const scale = 10n ** BigInt(fraction.length);
            const numerator = BigInt(`${whole}${fraction}`) * BigInt(unitPrice);
            const diff = 2n * (BigInt(result.value) * scale - numerator);
            expect(diff > -scale).toBe(true);
            expect(diff <= scale).toBe(true);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  test("calculateLineNetAmount is monotonic, ignores trailing zeros, and respects 0 and 1 identities", async () => {
    await assertProperty(
      "calculateLineNetAmount is monotonic, ignores trailing zeros, and respects 0 and 1 identities",
      fc.property(
        quantityPartsArb,
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        ({ whole, fraction }, extraZeros, priceA, priceDelta) => {
          const quantity = formatQuantity(whole, fraction);
          const paddedQuantity =
            fraction.length === 0
              ? `${whole}.${"0".repeat(extraZeros)}`
              : `${whole}.${fraction}${"0".repeat(extraZeros)}`;

          const base = calculateLineNetAmount({
            quantity,
            unitPriceMinor: cents(priceA),
          }).unwrap();
          const padded = calculateLineNetAmount({
            quantity: paddedQuantity,
            unitPriceMinor: cents(priceA),
          }).unwrap();
          const higherPrice = calculateLineNetAmount({
            quantity,
            unitPriceMinor: cents(priceA + priceDelta),
          }).unwrap();
          const higherQty = calculateLineNetAmount({
            quantity: formatQuantity(whole + 1, fraction),
            unitPriceMinor: cents(priceA),
          }).unwrap();

          expect(padded).toBe(base);
          expect(higherPrice).toBeGreaterThanOrEqual(base);
          expect(higherQty).toBeGreaterThanOrEqual(base);

          expect(
            calculateLineNetAmount({
              quantity: "0",
              unitPriceMinor: cents(priceA),
            }).unwrap(),
          ).toBe(cents(0));
          expect(
            calculateLineNetAmount({
              quantity,
              unitPriceMinor: cents(0),
            }).unwrap(),
          ).toBe(cents(0));
          expect(
            calculateLineNetAmount({
              quantity: "1",
              unitPriceMinor: cents(priceA),
            }).unwrap(),
          ).toBe(cents(priceA));
        },
      ),
      { numRuns: 300 },
    );
  });

  test("calculateLineNetAmount returns an error rather than losing precision past MAX_SAFE_INTEGER", async () => {
    await assertProperty(
      "calculateLineNetAmount returns an error rather than losing precision past MAX_SAFE_INTEGER",
      fc.property(
        fc.integer({ min: 2, max: 1000 }),
        fc.integer({
          min: Math.floor(Number.MAX_SAFE_INTEGER / 2) + 1,
          max: Number.MAX_SAFE_INTEGER,
        }),
        (whole, unitPrice) => {
          const result = calculateLineNetAmount({
            quantity: String(whole),
            unitPriceMinor: cents(unitPrice),
          });
          expect(result.isErr()).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});
