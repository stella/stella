import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { cents } from "./cents";
import { currencyMinorUnitDigits, formatMoneyCents } from "./display";
import {
  formatLocaleMinorUnitsInput,
  parseLocaleMinorUnits,
  toMajorUnitsText,
  toMinorUnits,
  tryToMinorUnits,
} from "./format";

// Currencies spanning 0, 2, and 3 minor-unit decimal places.
const CURRENCIES = ["JPY", "CZK", "EUR", "PLN", "USD", "KWD"] as const;
const LOCALES = [
  "en-US",
  "cs-CZ",
  "de-DE",
  "pl-PL",
  "sk-SK",
  "fr-FR",
  "ar-EG",
] as const;

const safeIntArb = fc.oneof(
  fc.integer({ min: -10_000_000, max: 10_000_000 }),
  fc.integer({
    min: Number.MAX_SAFE_INTEGER - 10_000,
    max: Number.MAX_SAFE_INTEGER,
  }),
  fc.integer({
    min: Number.MIN_SAFE_INTEGER,
    max: Number.MIN_SAFE_INTEGER + 10_000,
  }),
);

describe("minor/major conversion invariants", () => {
  test("toMajorUnitsText and toMinorUnits round-trip every safe integer including boundaries", async () => {
    await assertProperty(
      "toMajorUnitsText and toMinorUnits round-trip every safe integer including boundaries",
      fc.property(
        safeIntArb,
        fc.constantFrom(...CURRENCIES),
        (amount, currency) => {
          const text = toMajorUnitsText({ amountCents: amount, currency });
          expect(toMinorUnits({ amount: text, currency })).toBe(cents(amount));
        },
      ),
      { numRuns: 400 },
    );
  });

  test("tryToMinorUnits rounds half away from zero, is odd-symmetric, and ignores trailing zeros", async () => {
    await assertProperty(
      "tryToMinorUnits rounds half away from zero, is odd-symmetric, and ignores trailing zeros",
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.stringMatching(/^[0-9]{0,7}$/u),
        fc.integer({ min: 0, max: 4 }),
        fc.constantFrom(...CURRENCIES),
        (whole, fraction, trailingZeros, currency) => {
          const unsigned =
            fraction.length === 0 ? `${whole}` : `${whole}.${fraction}`;
          const withTrailingZeros =
            fraction.length === 0
              ? `${whole}.${"0".repeat(trailingZeros + 1)}`
              : `${whole}.${fraction}${"0".repeat(trailingZeros)}`;

          const positive = tryToMinorUnits({ amount: unsigned, currency });
          const negative = tryToMinorUnits({
            amount: `-${unsigned}`,
            currency,
          });
          const padded = tryToMinorUnits({
            amount: withTrailingZeros,
            currency,
          });

          expect(positive).not.toBeNull();
          expect(negative).not.toBeNull();
          expect(padded).toBe(positive);
          // Odd symmetry: -x rounds to -(round(x)) (half away from zero).
          expect(negative).toBe(
            positive === 0 ? cents(0) : cents(0 - (positive ?? 0)),
          );

          // Exact rational characterization for non-negative x = N / 10^f:
          // scaled = x * 10^d = (N * 10^d) / 10^f.
          const digits = currencyMinorUnitDigits(currency);
          const numerator =
            BigInt(`${whole}${fraction}`) * 10n ** BigInt(digits);
          const denominator = 10n ** BigInt(fraction.length);
          const diff = 2n * (BigInt(positive ?? 0) * denominator - numerator);
          expect(diff > -denominator).toBe(true);
          expect(diff <= denominator).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("locale minor-unit formatting invariants", () => {
  test("formatLocaleMinorUnitsInput and parseLocaleMinorUnits round-trip across locales and currencies", async () => {
    await assertProperty(
      "formatLocaleMinorUnitsInput and parseLocaleMinorUnits round-trip across locales and currencies",
      fc.property(
        safeIntArb,
        fc.constantFrom(...CURRENCIES),
        fc.constantFrom(...LOCALES),
        (amount, currency, locale) => {
          const formatted = formatLocaleMinorUnitsInput({
            amountCents: amount,
            currency,
            locale,
          });
          const parsed = parseLocaleMinorUnits({
            amount: formatted,
            currency,
            locale,
          });
          expect(parsed.isOk()).toBe(true);
          if (parsed.isOk()) {
            expect(parsed.value).toBe(cents(amount));
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test("formatMoneyCents preserves sign distinction even for negative subunit amounts", async () => {
    await assertProperty(
      "formatMoneyCents preserves sign distinction even for negative subunit amounts",
      fc.property(
        fc.integer({ min: 1, max: 100_000 }),
        fc.constantFrom(...CURRENCIES),
        fc.constantFrom(...LOCALES),
        (magnitude, currency, locale) => {
          const positive = formatMoneyCents({
            amountCents: magnitude,
            currency,
            locale,
          });
          const negative = formatMoneyCents({
            amountCents: -magnitude,
            currency,
            locale,
          });
          expect(negative).not.toBe(positive);
        },
      ),
      { numRuns: 200 },
    );
  });
});
