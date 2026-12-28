import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import type { CourtFeesRequest } from "@/api/lib/calculators/german-fees/court-fees";
import { calculateCourtFees } from "@/api/lib/calculators/german-fees/court-fees";

// Worked by hand from § 34 GKG and Anlage 1 GKG.

const answer = (...fees: CourtFeesRequest["fees"]) => {
  const result = calculateCourtFees({ fees });
  return Result.isOk(result)
    ? result.value
    : panic(`Expected an answer, got ${JSON.stringify(result.error)}`);
};

const fee = (
  number: CourtFeesRequest["fees"][number]["number"],
  value: string,
  startedOn = "2026-02-02",
) => ({ number, value, startedOn });

test("a payment order costs half a fee, at least the minimum of its day", () => {
  // At EUR 5 000: 0.5 × 170.50 = 85.25. At EUR 500: 0.5 × 40 = 20 → 38.
  expect(answer(fee("1100", "5000")).total).toBe("85.25");
  expect(answer(fee("1100", "500")).total).toBe("38.00");
  expect(answer(fee("1100", "500", "2025-05-31")).total).toBe("36.00");
});

test("the payment-order fee counts towards the lawsuit", () => {
  // 3.0 × 170.50 = 511.50, less 85.25.
  const result = answer(fee("1100", "5000"), fee("1210", "5000"));
  expect(result.fees[1]).toMatchObject({
    amount: "511.50",
    credit: "85.25",
    due: "426.25",
  });
  expect(result.total).toBe("511.50");
  expect(result.provisions.map(({ citation }) => citation)).toContain(
    "Anm. 1 zu Nr. 1210 KV GKG",
  );
});

test("only the value that went on to the lawsuit is credited", () => {
  // At EUR 2 000: 0.5 × 103 = 51.50.
  expect(answer(fee("1100", "5000"), fee("1210", "2000")).fees[1]?.credit).toBe(
    "51.50",
  );
});

test("an appeal reads the schedule of the day it was filed, without credit", () => {
  // 4.0 × 170.50 = 682.00; the lawsuit before June 2025: 3.0 × 161 = 483.00.
  const result = answer(
    fee("1210", "5000", "2025-02-03"),
    fee("1220", "5000", "2025-09-01"),
  );
  expect(result.fees.map(({ due }) => due)).toEqual(["483.00", "682.00"]);
});

test("unusable input and earlier proceedings are refused", () => {
  const refused = calculateCourtFees({
    fees: [fee("1210", "-1"), fee("1211", "5000", "gestern")],
  });
  expect(
    Result.isError(refused) && refused.error.code === "invalid_input"
      ? refused.error.issues.map(({ path, code }) => [path, code])
      : [],
  ).toEqual([
    ["fees[0].value", "invalid_amount"],
    ["fees[1].number", "duplicate_stage"],
    ["fees[1].startedOn", "invalid_date"],
  ]);
  const early = calculateCourtFees({ fees: [fee("1210", "1", "2020-12-31")] });
  expect(Result.isError(early) ? early.error.code : null).toBe(
    "regime_not_covered",
  );
});
