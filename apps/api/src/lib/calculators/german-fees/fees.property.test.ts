import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  formatMinorUnits,
  parseMinorUnits,
} from "@/api/lib/calculators/amounts";
import { calculateLawyerFees } from "@/api/lib/calculators/german-fees/lawyer-fees";
import {
  COURT_FEE_SCHEDULES,
  feeAtValue,
  LAWYER_FEE_SCHEDULES,
} from "@/api/lib/calculators/german-fees/schedules";

const valueArbitrary = fc.bigInt({ min: 1n, max: 3_000_000_000n });

const minor = (text: string): bigint =>
  parseMinorUnits(text) ?? panic(`Not an amount: ${text}`);

test("a higher value never has a lower fee", async () => {
  await assertProperty(
    "a higher value never has a lower fee",
    fc.property(
      fc.constantFrom(...LAWYER_FEE_SCHEDULES, ...COURT_FEE_SCHEDULES),
      valueArbitrary,
      valueArbitrary,
      (schedule, value, more) => {
        expect(feeAtValue(schedule, value + more)).toBeGreaterThanOrEqual(
          feeAtValue(schedule, value),
        );
      },
    ),
  );
});

test("a payment order before the lawsuit adds only its own expenses", async () => {
  // Credited whole, the payment-order fee is earned once; so with the letter's
  // half credited either way, the chain exceeds the direct lawsuit by the
  // payment order's flat expenses alone.
  await assertProperty(
    "a payment order before the lawsuit adds only its own expenses",
    fc.property(
      valueArbitrary,
      fc.integer({ min: 5, max: 25 }),
      fc.constantFrom("2024-05-05", "2026-05-05"),
      (value, tenths, mandateDate) => {
        const common = {
          mandateDate,
          value: formatMinorUnits(value),
          clients: 1,
          claim: "ordinary",
        } as const;
        const letter = {
          ...common,
          stage: "pre-litigation",
          fees: [{ number: "2300", rate: (tenths / 10).toFixed(1) }],
        } as const;
        const order = {
          ...common,
          stage: "payment-order",
          fees: [{ number: "3305" }],
        } as const;
        const lawsuit = {
          ...common,
          stage: "first-instance",
          fees: [{ number: "3100" }],
        } as const;
        const calculate = (
          stages: Parameters<typeof calculateLawyerFees>[0]["stages"],
        ) => {
          const result = calculateLawyerFees({ stages, vat: "not-charged" });
          return Result.isOk(result) ? result.value : panic(result.error.code);
        };
        const chain = calculate([letter, order, lawsuit]);
        const direct = calculate([letter, lawsuit]);
        const orderExpenses = chain.stages[1]?.expenses ?? panic("Order stage");
        expect(minor(chain.totals.net) - minor(direct.totals.net)).toBe(
          minor(orderExpenses),
        );
        for (const { net } of chain.stages) {
          expect(minor(net)).toBeGreaterThan(0n);
        }
      },
    ),
  );
});
