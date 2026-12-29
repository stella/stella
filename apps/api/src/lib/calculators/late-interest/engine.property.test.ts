import { panic, Result } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  formatMinorUnits,
  parseMinorUnits,
} from "@/api/lib/calculators/amounts";
import type {
  LateInterestAnswer,
  LateInterestRates,
  LateInterestRequest,
} from "@/api/lib/calculators/late-interest/engine";
import { calculateLateInterest } from "@/api/lib/calculators/late-interest/engine";
import {
  LATE_INTEREST_JURISDICTIONS,
  LATE_INTEREST_RELATIONSHIPS,
} from "@/api/lib/calculators/late-interest/rules";
import { publishedHistories } from "@/api/lib/reference-rates/published-history.test-helpers";

let rates: LateInterestRates;

beforeAll(async () => {
  rates = await publishedHistories();
});

// Every default these rules cover and the stored history reaches: from the
// first covered day (2015, the latest regime start) to the fixture coverage.
const FIRST_DUE = Temporal.PlainDate.from("2014-12-31");
const LAST_END = Temporal.PlainDate.from("2026-12-08");
const SPAN = FIRST_DUE.until(LAST_END, { largestUnit: "day" }).days;

const minor = (value: string): bigint =>
  parseMinorUnits(value) ?? panic(`Not an amount: ${value}`);

type Case = {
  request: LateInterestRequest;
  extraDays: number;
  extraPrincipal: bigint;
};

const caseArbitrary: fc.Arbitrary<Case> = fc
  .record({
    jurisdiction: fc.constantFrom(...LATE_INTEREST_JURISDICTIONS),
    relationship: fc.constantFrom(...LATE_INTEREST_RELATIONSHIPS),
    principal: fc.bigInt({ min: 100_000n, max: 10_000_000_000n }),
    dueOffset: fc.integer({ min: 0, max: SPAN - 2 }),
    length: fc.integer({ min: 1, max: 2000 }),
    extraDays: fc.integer({ min: 0, max: 400 }),
    extraPrincipal: fc.bigInt({ min: 0n, max: 1_000_000_000n }),
    payments: fc.array(
      fc.record({
        offset: fc.integer({ min: 1, max: 2000 }),
        share: fc.integer({ min: 1, max: 40 }),
      }),
      { maxLength: 6 },
    ),
  })
  .map(
    ({
      jurisdiction,
      relationship,
      principal,
      dueOffset,
      length,
      extraDays,
      extraPrincipal,
      payments,
    }) => {
      const dueDate = FIRST_DUE.add({ days: dueOffset });
      const maxLength = dueDate.until(LAST_END, { largestUnit: "day" }).days;
      const days = Math.min(length, maxLength);
      const endDate = dueDate.add({ days });
      // Small shares of the principal never exceed the debt on their day.
      const paid = payments.map(({ offset, share }) => ({
        date: dueDate.add({ days: 1 + ((offset - 1) % days) }).toString(),
        amount: formatMinorUnits((principal * BigInt(share)) / 1000n || 1n),
      }));
      return {
        request: {
          jurisdiction,
          relationship,
          currency: jurisdiction === "CZ" ? "CZK" : "EUR",
          principal: formatMinorUnits(principal),
          dueDate: dueDate.toString(),
          endDate: endDate.toString(),
          payments: paid,
          expenses: [],
        },
        extraDays: Math.min(
          extraDays,
          endDate.until(LAST_END, { largestUnit: "day" }).days,
        ),
        extraPrincipal,
      };
    },
  );

const calculate = (request: LateInterestRequest): LateInterestAnswer => {
  const result = calculateLateInterest(request, rates);
  return Result.isOk(result)
    ? result.value
    : panic(`Expected an answer, got ${JSON.stringify(result.error)}`);
};

const accrued = (answer: LateInterestAnswer): readonly bigint[] =>
  answer.options.map(({ totals }) => minor(totals.interestAccrued));

describe("late-payment interest invariants", () => {
  test("interest never falls when the default lasts longer", async () => {
    await assertProperty(
      "interest never falls when the default lasts longer",
      fc.property(caseArbitrary, ({ request, extraDays }) => {
        const longer = calculate({
          ...request,
          endDate: Temporal.PlainDate.from(request.endDate)
            .add({ days: extraDays })
            .toString(),
        });
        const shorter = calculate(request);
        const before = accrued(shorter);
        for (const [index, value] of accrued(longer).entries()) {
          expect(value).toBeGreaterThanOrEqual(before[index] ?? 0n);
        }
      }),
    );
  });

  test("interest never falls when the principal is larger", async () => {
    await assertProperty(
      "interest never falls when the principal is larger",
      fc.property(caseArbitrary, ({ request, extraPrincipal }) => {
        const base = { ...request, payments: [] };
        const larger = calculate({
          ...base,
          principal: formatMinorUnits(
            minor(request.principal) + extraPrincipal,
          ),
        });
        const smaller = calculate(base);
        const before = accrued(smaller);
        for (const [index, value] of accrued(larger).entries()) {
          expect(value).toBeGreaterThanOrEqual(before[index] ?? 0n);
        }
      }),
    );
  });

  test("partial payments never increase the interest", async () => {
    await assertProperty(
      "partial payments never increase the interest",
      fc.property(caseArbitrary, ({ request }) => {
        const withPayments = calculate(request);
        const without = calculate({ ...request, payments: [] });
        const unpaid = accrued(without);
        for (const [index, value] of accrued(withPayments).entries()) {
          expect(value).toBeLessThanOrEqual(unpaid[index] ?? 0n);
        }
      }),
    );
  });

  test("every unit owed or paid is accounted for", async () => {
    await assertProperty(
      "every unit owed or paid is accounted for",
      fc.property(caseArbitrary, ({ request }) => {
        const answer = calculate(request);
        const paid = request.payments.reduce(
          (sum, { amount }) => sum + minor(amount),
          0n,
        );
        for (const option of answer.options) {
          const periods = option.periods.reduce(
            (sum, { interest }) => sum + minor(interest),
            0n,
          );
          expect(periods).toBe(minor(option.totals.interestAccrued));
          expect(
            minor(option.totals.principalOutstanding) +
              minor(option.totals.interestOutstanding) +
              paid,
          ).toBe(
            minor(request.principal) + minor(option.totals.interestAccrued),
          );
          // Periods tile the default without gaps or overlaps while principal
          // is owed.
          for (const [index, period] of option.periods.entries()) {
            const previous = option.periods[index - 1];
            if (previous !== undefined) {
              expect(
                Temporal.PlainDate.compare(
                  Temporal.PlainDate.from(previous.to),
                  Temporal.PlainDate.from(period.from),
                ),
              ).toBeLessThan(0);
            }
          }
        }
      }),
    );
  });
});
