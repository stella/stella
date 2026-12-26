import { describe, expect, test } from "bun:test";

import type { ExpenseFormValues } from "@/components/billing/expense-form";

import { changedExpenseValues } from "./expense-form.logic";

const priced = (amount: number, currency: string): ExpenseFormValues => ({
  matterId: "work-item-1",
  dateIncurred: "2026-10-08",
  money: { amount, currency },
  category: "travel",
  description: "Train",
  billable: true,
  markup: 0,
});

describe("the changed amount of an expense", () => {
  // 1250 minor units are JPY 1,250, USD 12.50 and KWD 1.250.
  const currencies = ["JPY", "USD", "KWD"];
  for (const from of currencies) {
    for (const to of currencies) {
      for (const amount of [1250, 1300]) {
        test(`${from} 1250 to ${to} ${amount} is sent whole or not at all`, () => {
          expect(
            changedExpenseValues(priced(1250, from), priced(amount, to)),
          ).toEqual(
            from === to && amount === 1250
              ? {}
              : { money: { amount, currency: to } },
          );
        });
      }
    }
  }
});
