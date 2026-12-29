import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import { invoiceReceivableTotals } from "./invoice-payment-amounts";
import { invoiceReceivableAging } from "./receivable-aging";

const today = "2024-03-30";
const invoice = {
  currency: "EUR",
  outstandingAmount: 100,
  dueDate: "2024-02-29",
};

test("the day after a due date starts aging, including the leap day", () => {
  const dates = [
    null,
    "2024-03-31",
    today,
    "2024-03-29",
    "2024-02-29",
    "2024-02-28",
    "2024-01-30",
    "2024-01-29",
    "2023-12-31",
    "2023-12-30",
  ];
  const result = invoiceReceivableAging(
    dates.map((dueDate) => ({ ...invoice, dueDate })),
    today,
  );
  expect(
    result?.bands.map(({ key, items }) => [
      key,
      items.map((item) => item.dueDate),
    ]),
  ).toEqual([
    ["through30", ["2024-03-29", "2024-02-29"]],
    ["through60", ["2024-02-28", "2024-01-30"]],
    ["through90", ["2024-01-29", "2023-12-31"]],
    ["over90", ["2023-12-30"]],
  ]);
});

test("inconsistent dates and overflowing open balances cannot yield a partial breakdown", () => {
  for (const invalid of [
    "2025-02-29",
    "0000-01-01",
    "2024-03-30T00:00:00Z",
    "",
  ]) {
    expect(invoiceReceivableAging([invoice], invalid)).toBeNull();
    expect(
      invoiceReceivableAging(
        [invoice, { ...invoice, dueDate: invalid }],
        today,
      ),
    ).toBeNull();
  }
  const last = { ...invoice, outstandingAmount: Number.MAX_SAFE_INTEGER };
  const later = { ...invoice, dueDate: today };
  expect(invoiceReceivableAging([last, later], today)).toBeNull();
  expect(invoiceReceivableAging([later, last], today)).toBeNull();
  expect(
    invoiceReceivableAging(
      [last, { ...invoice, currency: "CZK" }],
      today,
    )?.bands.at(0)?.amounts,
  ).toEqual([
    { currency: "CZK", amountCents: cents(100) },
    { currency: "EUR", amountCents: cents(Number.MAX_SAFE_INTEGER) },
  ]);
});

test("aging assigns each overdue amount exactly once within its currency", async () => {
  await assertProperty(
    "aging assigns each overdue amount exactly once within its currency",
    fc.property(
      fc.array(
        fc.record({
          days: fc.option(
            fc.oneof(fc.constant(0), fc.integer({ min: -70, max: 365 })),
          ),
          currency: fc.constantFrom("CZK", "EUR", "USD"),
          outstandingAmount: fc.integer({ min: 1, max: 1_000_000 }),
        }),
      ),
      (rows) => {
        const invoices = rows.map((row, id) => ({
          ...row,
          id,
          dueDate:
            row.days === null
              ? null
              : new Date(Date.UTC(2024, 2, 30 - row.days))
                  .toISOString()
                  .slice(0, 10),
        }));
        const result =
          invoiceReceivableAging(invoices, today) ??
          panic("Expected complete balances for calendar dates");
        const { bands, dueToday, dueLater, withoutDueDate, ...totals } = result;
        expect(withoutDueDate.items).toEqual(
          invoices.filter(({ days }) => days === null),
        );
        expect(dueLater.items).toEqual(
          invoices.filter(({ days }) => days !== null && days < 0),
        );
        const due = invoices.filter(({ days }) => days === 0);
        expect(dueToday.items).toEqual(due);
        expect(invoiceReceivableTotals(invoices, today)).toEqual(totals);
        const overdue = invoices.filter(
          ({ days }) => days !== null && days > 0,
        );
        const assigned = bands.flatMap((band) => band.items);
        expect(assigned.toSorted((a, b) => a.id - b.id)).toEqual(overdue);
        expect(bands.every(({ items }) => items.length > 0)).toBe(true);
        const groups = [dueToday, dueLater, withoutDueDate, ...bands];
        expect(
          groups.flatMap(({ items }) => items).toSorted((a, b) => a.id - b.id),
        ).toEqual(invoices);
        for (const { items, amounts } of groups) {
          expect(invoiceReceivableTotals(items, today)?.amounts).toEqual(
            amounts,
          );
        }
      },
    ),
  );
});
