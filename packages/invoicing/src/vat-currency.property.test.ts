import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import type { VatBreakdownLine } from "./types";
import {
  homeCurrencyVat,
  normalizeVatExchangeRate,
  VAT_RATE_QUOTE_BASIS,
  type VatRateCountry,
  vatRateReferenceDate,
  type VatRateSource,
  vatTaxPointDate,
} from "./vat-currency";

const COUNTRIES: readonly VatRateCountry[] = ["CZ", "SK", "PL"];
const SOURCES: readonly VatRateSource[] = ["CNB", "ECB", "NBP"];

const positiveDecimalArb = fc
  .record({
    whole: fc.integer({ min: 0, max: 10_000 }),
    fraction: fc.stringMatching(/^[0-9]{0,6}$/u),
  })
  .filter(({ whole, fraction }) => BigInt(`${whole}${fraction}`) > 0n)
  .map(({ whole, fraction }) => ({
    text: fraction.length === 0 ? String(whole) : `${whole}.${fraction}`,
    coefficient: BigInt(`${whole}${fraction}`),
    scale: fraction.length,
  }));

const expectHalfAwayFromZero = (
  actual: bigint,
  numerator: bigint,
  denominator: bigint,
) => {
  const absActual = actual < 0n ? -actual : actual;
  const absNumerator = numerator < 0n ? -numerator : numerator;
  const diff = 2n * (absActual * denominator - absNumerator);
  expect(diff > -denominator).toBe(true);
  expect(diff <= denominator).toBe(true);
  if (numerator < 0n) {
    expect(actual <= 0n).toBe(true);
  } else {
    expect(actual >= 0n).toBe(true);
  }
};

describe("normalizeVatExchangeRate invariants", () => {
  test("normalizeVatExchangeRate satisfies the exact half-up rational specification and trims trailing zeros", async () => {
    await assertProperty(
      "normalizeVatExchangeRate satisfies the exact half-up rational specification and trims trailing zeros",
      fc.property(
        positiveDecimalArb,
        fc.constantFrom(1n, 10n, 100n, 1000n),
        fc.integer({ min: 2, max: 12 }),
        (quote, units, precision) => {
          const normalized = normalizeVatExchangeRate({
            quote: quote.text,
            units,
            precision,
          });

          expect(normalized.endsWith(".")).toBe(false);
          if (normalized.includes(".")) {
            expect(normalized.endsWith("0")).toBe(false);
          }

          const [whole = "0", fraction = ""] = normalized.split(".");
          expect(fraction.length).toBeLessThanOrEqual(precision);
          const actualScaled =
            BigInt(`${whole}${fraction}`) *
            10n ** BigInt(precision - fraction.length);
          const numerator = quote.coefficient * 10n ** BigInt(precision);
          const denominator = 10n ** BigInt(quote.scale) * units;
          expectHalfAwayFromZero(actualScaled, numerator, denominator);
        },
      ),
      { numRuns: 400 },
    );
  });

  test("normalizeVatExchangeRate is invariant when quote and units scale by 10 together", async () => {
    await assertProperty(
      "normalizeVatExchangeRate is invariant when quote and units scale by 10 together",
      fc.property(
        fc.integer({ min: 1, max: 50_000 }),
        fc.constantFrom(1n, 10n, 100n),
        fc.integer({ min: 4, max: 12 }),
        (wholeQuote, units, precision) => {
          const base = normalizeVatExchangeRate({
            quote: String(wholeQuote),
            units,
            precision,
          });
          const scaled = normalizeVatExchangeRate({
            quote: String(wholeQuote * 10),
            units: units * 10n,
            precision,
          });
          expect(scaled).toBe(base);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("homeCurrencyVat invariants", () => {
  const bucketArb: fc.Arbitrary<VatBreakdownLine> = fc.record({
    vatRateBps: fc.constantFrom(0, 500, 800, 1200, 2100, 2300),
    vatTreatment: fc.constant("domestic_vat" as const),
    netAmountMinor: fc.integer({ min: -5_000_000, max: 5_000_000 }).map(cents),
    vatAmountMinor: fc.integer({ min: -1_000_000, max: 1_000_000 }).map(cents),
    grossAmountMinor: fc
      .integer({ min: -6_000_000, max: 6_000_000 })
      .map(cents),
  });

  test("homeCurrencyVat converts each bucket half-away-from-zero, sums to total, and is odd-symmetric", async () => {
    await assertProperty(
      "homeCurrencyVat converts each bucket half-away-from-zero, sums to total, and is odd-symmetric",
      fc.property(
        fc.constantFrom(...COUNTRIES),
        fc.constantFrom(...SOURCES),
        fc.constantFrom(
          { currency: "JPY", units: 1n },
          { currency: "USD", units: 100n },
          { currency: "KWD", units: 1000n },
          { currency: "CLF", units: 10_000n },
        ),
        positiveDecimalArb.filter(
          ({ coefficient, scale }) =>
            // Keep rates in a realistic exchange-rate band so inverted ECB rates stay within safe integers.
            coefficient * 100n >= 10n ** BigInt(scale) &&
            coefficient <= 10_000n * 10n ** BigInt(scale),
        ),
        fc.array(bucketArb, { maxLength: 6 }),
        (country, source, { currency, units }, rate, vatBreakdown) => {
          const converted = homeCurrencyVat({
            country,
            currency,
            source,
            rate: rate.text,
            vatBreakdown,
          });

          expect(converted.byRate.length).toBe(vatBreakdown.length);
          const sum = converted.byRate.reduce(
            (total, bucket) => total + bucket.vatAmountMinor,
            0,
          );
          expect(converted.totalVatAmountMinor).toBe(cents(sum));

          const basis = VAT_RATE_QUOTE_BASIS[source];
          for (const [index, bucket] of vatBreakdown.entries()) {
            const actual = converted.byRate[index]?.vatAmountMinor;
            expect(actual).toBeDefined();
            const scalePow = 10n ** BigInt(rate.scale);
            // The three home currencies all have 100 minor units per unit.
            const scaled = BigInt(bucket.vatAmountMinor) * 100n;
            const [numerator, denominator] =
              basis === "home_per_foreign"
                ? [scaled * rate.coefficient, scalePow * units]
                : [scaled * scalePow, rate.coefficient * units];
            expectHalfAwayFromZero(BigInt(actual ?? 0), numerator, denominator);
          }

          const negated = homeCurrencyVat({
            country,
            currency,
            source,
            rate: rate.text,
            vatBreakdown: vatBreakdown.map((bucket) => ({
              ...bucket,
              vatAmountMinor: cents(0 - bucket.vatAmountMinor),
            })),
          });
          expect(negated.totalVatAmountMinor).toBe(
            converted.totalVatAmountMinor === 0
              ? cents(0)
              : cents(0 - converted.totalVatAmountMinor),
          );
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("VAT date selection invariants", () => {
  const isoDateArb = fc
    .record({
      year: fc.integer({ min: 2020, max: 2030 }),
      month: fc.integer({ min: 1, max: 12 }),
      day: fc.integer({ min: 1, max: 28 }),
    })
    .map(
      ({ year, month, day }) =>
        `${String(year)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    );

  test("vatRateReferenceDate never follows vatTaxPointDate and tax point stays within its input dates", async () => {
    await assertProperty(
      "vatRateReferenceDate never follows vatTaxPointDate and tax point stays within its input dates",
      fc.property(
        fc.constantFrom(...COUNTRIES),
        isoDateArb,
        fc.option(isoDateArb, { nil: null }),
        (country, invoiceDate, taxableSupplyDate) => {
          const input = { country, invoiceDate, taxableSupplyDate };
          const taxPoint = vatTaxPointDate(input);
          const reference = vatRateReferenceDate(input);

          expect(
            taxPoint === invoiceDate || taxPoint === taxableSupplyDate,
          ).toBe(true);
          expect(reference <= taxPoint).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });
});
