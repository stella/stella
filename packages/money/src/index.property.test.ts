import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  applyMarkupCents,
  cents,
  MoneyTotals,
  prorateHourlyCents,
  timeEntryAmount,
} from "./index";

/**
 * Specification of non-negative half-up rounding of `numerator / denominator`:
 * the rounded integer `q` is the unique integer such that
 *   -denominator < 2 * (q * denominator - numerator) <= denominator
 * i.e. |q - numerator/denominator| <= 1/2, with exact half-integers rounding up.
 */
const expectHalfUpRounding = (
  actual: number,
  numerator: bigint,
  denominator: bigint,
) => {
  const diff = 2n * (BigInt(actual) * denominator - numerator);
  expect(diff > -denominator).toBe(true);
  expect(diff <= denominator).toBe(true);
};

describe("prorateHourlyCents invariants", () => {
  test("prorateHourlyCents satisfies the exact half-up rational specification", async () => {
    await assertProperty(
      "prorateHourlyCents satisfies the exact half-up rational specification",
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 100_000_000 }),
        (billedMinutes, rate) => {
          const result = prorateHourlyCents({
            billedMinutes,
            hourlyRateCents: cents(rate),
          });
          expectHalfUpRounding(
            result,
            BigInt(billedMinutes) * BigInt(rate),
            60n,
          );
        },
      ),
      { numRuns: 400 },
    );
  });

  test("prorateHourlyCents is monotonic in minutes and rate and exact on whole hours", async () => {
    await assertProperty(
      "prorateHourlyCents is monotonic in minutes and rate and exact on whole hours",
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 1000 }),
        (minutesA, minutesDelta, rateA, rateDelta, wholeHours) => {
          const minutesB = minutesA + minutesDelta;
          const rateB = rateA + rateDelta;

          const base = prorateHourlyCents({
            billedMinutes: minutesA,
            hourlyRateCents: cents(rateA),
          });
          const moreMinutes = prorateHourlyCents({
            billedMinutes: minutesB,
            hourlyRateCents: cents(rateA),
          });
          const higherRate = prorateHourlyCents({
            billedMinutes: minutesA,
            hourlyRateCents: cents(rateB),
          });

          expect(moreMinutes).toBeGreaterThanOrEqual(base);
          expect(higherRate).toBeGreaterThanOrEqual(base);

          const exactWhole = prorateHourlyCents({
            billedMinutes: wholeHours * 60,
            hourlyRateCents: cents(rateA),
          });
          expect(exactWhole).toBe(cents(wholeHours * rateA));
        },
      ),
      { numRuns: 300 },
    );
  });

  test("timeEntryAmount zeroes no-charge entries and delegates chargeable ones", async () => {
    await assertProperty(
      "timeEntryAmount zeroes no-charge entries and delegates chargeable ones",
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        (billedMinutes, rate) => {
          const rateAtEntry = cents(rate);
          expect(
            timeEntryAmount({ billedMinutes, rateAtEntry, noCharge: true }),
          ).toBe(cents(0));
          expect(
            timeEntryAmount({ billedMinutes, rateAtEntry, noCharge: false }),
          ).toBe(
            prorateHourlyCents({ billedMinutes, hourlyRateCents: rateAtEntry }),
          );
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("applyMarkupCents invariants", () => {
  test("applyMarkupCents satisfies the exact half-up rational specification", async () => {
    await assertProperty(
      "applyMarkupCents satisfies the exact half-up rational specification",
      fc.property(
        fc.integer({ min: 0, max: 100_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, markupPercent) => {
          const result = applyMarkupCents({
            amountCents: cents(amount),
            markupPercent,
          });
          expectHalfUpRounding(
            result,
            BigInt(amount) * (100n + BigInt(markupPercent)),
            100n,
          );
        },
      ),
      { numRuns: 400 },
    );
  });

  test("applyMarkupCents is monotonic and exact at 0% and 100%", async () => {
    await assertProperty(
      "applyMarkupCents is monotonic and exact at 0% and 100%",
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: 0, max: 500 }),
        (amount, amountDelta, pct, pctDelta) => {
          expect(
            applyMarkupCents({ amountCents: cents(amount), markupPercent: 0 }),
          ).toBe(cents(amount));
          expect(
            applyMarkupCents({
              amountCents: cents(amount),
              markupPercent: 100,
            }),
          ).toBe(cents(amount * 2));

          const base = applyMarkupCents({
            amountCents: cents(amount),
            markupPercent: pct,
          });
          const higherAmount = applyMarkupCents({
            amountCents: cents(amount + amountDelta),
            markupPercent: pct,
          });
          const higherPct = applyMarkupCents({
            amountCents: cents(amount),
            markupPercent: pct + pctDelta,
          });
          expect(higherAmount).toBeGreaterThanOrEqual(base);
          expect(higherPct).toBeGreaterThanOrEqual(base);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("MoneyTotals invariants", () => {
  const entryArb = fc.record({
    currency: fc.constantFrom("CZK", "EUR", "JPY", "KWD", "PLN", "USD"),
    amount: fc.integer({ min: -10_000_000, max: 10_000_000 }),
  });

  test("MoneyTotals is order-independent and keeps currencies isolated and sorted", async () => {
    await assertProperty(
      "MoneyTotals is order-independent and keeps currencies isolated and sorted",
      fc.property(
        fc.array(entryArb, { maxLength: 40 }),
        fc.nat(),
        (items, rotation) => {
          const forward = new MoneyTotals();
          for (const item of items) {
            forward.add(item.currency, cents(item.amount));
          }

          const offset = items.length === 0 ? 0 : rotation % items.length;
          const rotatedItems = [
            ...items.slice(offset),
            ...items.slice(0, offset),
          ];
          const rotated = new MoneyTotals();
          for (const item of rotatedItems) {
            rotated.add(item.currency, cents(item.amount));
          }

          const reversed = new MoneyTotals();
          for (const item of items.toReversed()) {
            reversed.add(item.currency, cents(item.amount));
          }

          const entries = forward.entries();
          expect(rotated.entries()).toEqual(entries);
          expect(reversed.entries()).toEqual(entries);

          // Sorted deterministically by UTF-16 code unit order.
          for (let i = 1; i < entries.length; i += 1) {
            const prev = entries.at(i - 1)?.currency ?? "";
            const curr = entries.at(i)?.currency ?? "";
            expect(prev < curr).toBe(true);
          }

          // Exact per-currency conservation.
          for (const entry of entries) {
            const expected = items
              .filter((item) => item.currency === entry.currency)
              .reduce((sum, item) => sum + item.amount, 0);
            expect(entry.amountCents).toBe(cents(expected));
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  test("MoneyTotals is additive across partitions", async () => {
    await assertProperty(
      "MoneyTotals is additive across partitions",
      fc.property(
        fc.array(entryArb, { maxLength: 25 }),
        fc.array(entryArb, { maxLength: 25 }),
        (left, right) => {
          const combined = new MoneyTotals();
          for (const item of [...left, ...right]) {
            combined.add(item.currency, cents(item.amount));
          }

          const leftTotals = new MoneyTotals();
          for (const item of left) {
            leftTotals.add(item.currency, cents(item.amount));
          }
          const rightTotals = new MoneyTotals();
          for (const item of right) {
            rightTotals.add(item.currency, cents(item.amount));
          }

          const merged = new MoneyTotals();
          for (const entry of [
            ...leftTotals.entries(),
            ...rightTotals.entries(),
          ]) {
            merged.add(entry.currency, entry.amountCents);
          }

          expect(merged.entries()).toEqual(combined.entries());
        },
      ),
      { numRuns: 200 },
    );
  });
});
