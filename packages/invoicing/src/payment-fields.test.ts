import { Result } from "better-result";
import { expect, test } from "bun:test";

import { compactPaymentDate } from "./payment-fields";

const inCalendar = (date: string): boolean =>
  Result.isOk(
    Result.try(() => Temporal.PlainDate.from(date, { overflow: "reject" })),
  );

// 1900 and 2100 are no leap years, 2000 is one.
test.each([1900, 2000, 2023, 2024, 2100])(
  "a payment date in %i is accepted exactly when the calendar has it",
  (year) => {
    for (let month = 0; month <= 13; month += 1) {
      for (let day = 0; day <= 32; day += 1) {
        const compact = `${String(year)}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`;
        const date = `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6)}`;
        const parsed = compactPaymentDate(date);
        expect([date, parsed.isOk() ? parsed.value : null]).toEqual([
          date,
          inCalendar(date) ? compact : null,
        ]);
      }
    }
  },
);

test("a payment date in another notation is refused", () => {
  for (const date of ["", "20260514", "14.5.2026", "2026-5-14"]) {
    const parsed = compactPaymentDate(date);
    expect(parsed.isErr() && parsed.error.message).toBe(
      "QR payment due date must use YYYY-MM-DD",
    );
  }
});
