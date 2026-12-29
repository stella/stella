import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  INVOICE_PAYMENT_METHODS,
  INVOICE_STATUSES,
} from "@stll/api-contract/billing";
import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import {
  amountDueCents,
  invoiceAllocationBalance,
  invoiceAmountDue,
  invoiceCreditPreview,
  invoiceOverpaymentTotals,
  invoicePaymentAmounts,
  invoicePaymentBreakdown,
  invoicePaymentDays,
  invoicePaymentRemainder,
  invoicePaymentReversal,
  invoicePaymentState,
  invoiceReceivableTotals,
  invoiceRefundReversal,
  invoiceSettlement,
  isInvoiceSettled,
  paidAmountOf,
} from "./invoice-payment-amounts";
import type { InvoiceDocumentType } from "./types";

const statusArb = fc.constantFrom(...INVOICE_STATUSES);
const documentTypeArb = fc.constantFrom<InvoiceDocumentType>(
  "invoice",
  "credit_note",
);
const totalAmountArb = fc.integer({ min: -10_000_000, max: 10_000_000 });
const nonNegativeCentsArb = fc.integer({ min: 0, max: 10_000_000 });

describe("invoice payment amounts properties", () => {
  test("conservation law: payable, credited, paid, outstanding, and refund always reconcile", async () => {
    await assertProperty(
      "conservation law: payable, credited, paid, outstanding, and refund always reconcile",
      fc.property(
        totalAmountArb,
        nonNegativeCentsArb,
        nonNegativeCentsArb,
        statusArb,
        (totalAmount, paidAmount, creditedAmount, status) => {
          const balance = { totalAmount, paidAmount, creditedAmount, status };
          const payable = Math.abs(totalAmount);
          const remaining = Math.max(0, payable - creditedAmount);
          const result = invoicePaymentAmounts(balance);
          const amountDue = amountDueCents(invoiceAmountDue(balance));

          expect(result.outstandingAmount).toBe(amountDue);
          expect(result.paidAmount).toBe(cents(paidAmount));
          expect(amountDue).toBeGreaterThanOrEqual(0);
          expect(amountDue).toBe(cents(Math.max(0, remaining - paidAmount)));

          if (paidAmount > remaining) {
            expect(result.settlement).toEqual({
              kind: "overpaid",
              refundAmount: cents(paidAmount - remaining),
            });
            expect(amountDue).toBe(cents(0));
          } else {
            expect(result.settlement.kind).not.toBe("overpaid");
            expect(amountDue + paidAmount).toBe(remaining);
          }
        },
      ),
    );
  });

  test("credit notes alone never mark a nonzero invoice as paid or settled", async () => {
    await assertProperty(
      "credit notes alone never mark a nonzero invoice as paid or settled",
      fc.property(
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.integer({ min: 1, max: 10_000_000 }),
        statusArb,
        (absTotal, extraCredit, status) => {
          const creditedAmount = absTotal + extraCredit;
          const balance = {
            totalAmount: absTotal,
            paidAmount: 0,
            creditedAmount,
            status,
          };
          expect(invoiceSettlement(balance)).toEqual({ kind: "credited" });
          expect(isInvoiceSettled(balance)).toBe(false);
          expect(amountDueCents(invoiceAmountDue(balance))).toBe(cents(0));
          expect(
            invoicePaymentState({ ...balance, documentType: "invoice" }),
          ).toEqual({ status: "not_payable" });
        },
      ),
    );
  });

  test("monotonicity: adding payments or credits never increases amount due", async () => {
    await assertProperty(
      "monotonicity: adding payments or credits never increases amount due",
      fc.property(
        totalAmountArb,
        nonNegativeCentsArb,
        nonNegativeCentsArb,
        fc.integer({ min: 0, max: 5_000_000 }),
        fc.integer({ min: 0, max: 5_000_000 }),
        (totalAmount, paidAmount, creditedAmount, deltaPaid, deltaCredited) => {
          const before = amountDueCents(
            invoiceAmountDue({ totalAmount, paidAmount, creditedAmount }),
          );
          const after = amountDueCents(
            invoiceAmountDue({
              totalAmount,
              paidAmount: paidAmount + deltaPaid,
              creditedAmount: creditedAmount + deltaCredited,
            }),
          );
          expect(after).toBeLessThanOrEqual(before);
        },
      ),
    );
  });

  test("credit notes are never payable and due invoices always carry positive amountMinor", async () => {
    await assertProperty(
      "credit notes are never payable and due invoices always carry positive amountMinor",
      fc.property(
        totalAmountArb,
        nonNegativeCentsArb,
        nonNegativeCentsArb,
        statusArb,
        documentTypeArb,
        (totalAmount, paidAmount, creditedAmount, status, documentType) => {
          const state = invoicePaymentState({
            totalAmount,
            paidAmount,
            creditedAmount,
            status,
            documentType,
          });
          if (documentType === "credit_note") {
            expect(state).toEqual({ status: "not_payable" });
            return;
          }
          const due = invoiceAmountDue({
            totalAmount,
            paidAmount,
            creditedAmount,
          });
          if (amountDueCents(due) > 0) {
            expect(state).toEqual({ status: "due", amountMinor: due });
          } else if (
            isInvoiceSettled({
              totalAmount,
              paidAmount,
              creditedAmount,
              status,
            })
          ) {
            expect(state).toEqual({ status: "settled" });
          } else {
            expect(state).toEqual({ status: "not_payable" });
          }
        },
      ),
    );
  });

  test("paidAmountOf ignores voided payments and is invariant under permutation", async () => {
    await assertProperty(
      "paidAmountOf ignores voided payments and is invariant under permutation",
      fc.property(
        fc.array(
          fc.record({
            amount: fc.integer({ min: 0, max: 1_000_000 }),
            voided: fc.boolean(),
          }),
          { maxLength: 25 },
        ),
        (items) => {
          const payments = items.map((item, idx) => ({
            amount: item.amount,
            voidedAt: item.voided
              ? new Date(1_700_000_000_000 + idx * 1000)
              : null,
          }));
          const reversed = payments.toReversed();
          const expected = items.reduce(
            (sum, item) => sum + (item.voided ? 0 : item.amount),
            0,
          );
          expect(paidAmountOf(payments)).toBe(expected);
          expect(paidAmountOf(reversed)).toBe(expected);
        },
      ),
    );
  });
});

test("open and overdue amounts reconcile per currency in any invoice order", async () => {
  await assertProperty(
    "open and overdue amounts reconcile per currency in any invoice order",
    fc.property(
      fc.array(
        fc.record({
          currency: fc.constantFrom("CZK", "EUR", "USD"),
          dueDate: fc.constantFrom(
            null,
            "2024-02-29",
            "2024-03-01",
            "2024-03-02",
          ),
          outstandingAmount: fc.integer({ min: 1, max: 1_000_000 }),
        }),
      ),
      (items) => {
        const today = "2024-03-01";
        const overdue = items.filter(({ dueDate }) => dueDate === "2024-02-29");
        const totals = (rows: typeof items) =>
          [...new Set(rows.map(({ currency }) => currency))]
            .toSorted()
            .map((currency) => {
              let amount = 0;
              for (const row of rows) {
                if (row.currency === currency) {
                  amount += row.outstandingAmount;
                }
              }
              return { currency, amountCents: cents(amount) };
            });
        const expected = {
          amounts: totals(items),
          overdueAmounts: totals(overdue),
          overdueCount: overdue.length,
        };
        const refunds = items.map(({ currency, outstandingAmount }) => ({
          currency,
          paidAmount: outstandingAmount + 100,
          refundAmount: outstandingAmount,
        }));
        expect(invoiceOverpaymentTotals(refunds)).toEqual(expected.amounts);
        expect(invoiceOverpaymentTotals(refunds.toReversed())).toEqual(
          expected.amounts,
        );
        expect(invoiceReceivableTotals(items, today)).toEqual(expected);
        expect(invoiceReceivableTotals(items.toReversed(), today)).toEqual(
          expected,
        );
      },
    ),
  );
});

test("a draft credit reduces the original balance before adding to its excess", async () => {
  await assertProperty(
    "a draft credit reduces the original balance before adding to its excess",
    fc.property(
      fc.integer({ min: 1, max: 10_000_000 }),
      nonNegativeCentsArb,
      nonNegativeCentsArb,
      nonNegativeCentsArb,
      (credit, priorCredit, remaining, payment) => {
        const totalAmount = priorCredit + credit + remaining;
        const paidAmount = Math.min(totalAmount, payment);
        const preview = invoiceCreditPreview({
          original: {
            status: "sent",
            totalAmount,
            paidAmount,
            creditedAmount: priorCredit,
            refundedAmount: 0,
          },
          creditAmount: -credit,
        });
        expect(preview?.current.outstandingAmount).toBe(
          cents(Math.max(0, credit + remaining - paidAmount)),
        );
        expect(preview?.projected.outstandingAmount).toBe(
          cents(Math.max(0, remaining - paidAmount)),
        );
        expect(preview?.projected.paidAmount).toBe(cents(paidAmount));
        if (paidAmount > remaining) {
          expect(preview?.projected.settlement).toEqual({
            kind: "overpaid",
            refundAmount: cents(paidAmount - remaining),
          });
        } else {
          expect(preview?.projected.settlement.kind).not.toBe("overpaid");
        }
      },
    ),
  );
});

test("a refund uses up excess without restoring credit capacity", async () => {
  await assertProperty(
    "a refund uses up excess without restoring credit capacity",
    fc.property(
      fc.integer({ min: 1, max: 10_000_000 }),
      fc.integer({ min: 1, max: 10_000_000 }),
      nonNegativeCentsArb,
      nonNegativeCentsArb,
      nonNegativeCentsArb,
      (refund, draft, unpaid, unreturned, rest) => {
        const gross = unpaid + refund + unreturned;
        const totalAmount = gross + draft + rest;
        const paidAmount = totalAmount - unpaid;
        const original = {
          status: "paid",
          totalAmount,
          paidAmount,
          creditedAmount: gross - refund,
          refundedAmount: refund,
          grossCreditedAmount: gross,
        } as const;
        const preview = invoiceCreditPreview({
          original,
          creditAmount: -draft,
        });
        expect(preview?.current.settlement).toEqual(
          unreturned === 0
            ? { kind: "paid" }
            : { kind: "overpaid", refundAmount: cents(unreturned) },
        );
        expect(preview?.projected.settlement).toEqual({
          kind: "overpaid",
          refundAmount: cents(unreturned + draft),
        });
        expect(preview?.projected.paidAmount).toBe(cents(paidAmount));
        expect(
          invoiceCreditPreview({
            original,
            creditAmount: -(draft + rest + 1),
          }),
        ).toBeNull();
      },
    ),
  );
});

test("refunds require matching gross credits and actual receipts", () => {
  const original = {
    totalAmount: 100,
    paidAmount: 90,
    creditedAmount: 10,
    refundedAmount: 20,
    grossCreditedAmount: 30,
    status: "sent",
  } as const;
  expect(
    invoiceCreditPreview({ original, creditAmount: -70 })?.projected.settlement,
  ).toEqual({
    kind: "overpaid",
    refundAmount: cents(70),
  });
  for (const unsupported of [
    { grossCreditedAmount: null },
    { grossCreditedAmount: 29 },
    { grossCreditedAmount: 30.1 },
    { grossCreditedAmount: 101 },
    { paidAmount: 89 },
    { paidAmount: 101 },
    { creditedAmount: 11 },
    { refundedAmount: 20.5, grossCreditedAmount: 30.5 },
    { refundedAmount: -1, grossCreditedAmount: 9 },
  ]) {
    expect(
      invoiceCreditPreview({
        original: { ...original, ...unsupported },
        creditAmount: -1,
      }),
    ).toBeNull();
  }
});

test("a credit preview requires an issued, evidenced original and a bounded negative credit", () => {
  const original = {
    totalAmount: Number.MAX_SAFE_INTEGER,
    paidAmount: 0,
    creditedAmount: Number.MAX_SAFE_INTEGER - 1,
    refundedAmount: 0,
    status: "sent",
  } as const;
  expect(
    invoiceCreditPreview({ original, creditAmount: -1 })?.projected.settlement
      .kind,
  ).toBe("credited");
  for (const creditAmount of [
    0,
    1,
    -0.5,
    -2,
    Number.NEGATIVE_INFINITY,
    Number.NaN,
  ]) {
    expect(invoiceCreditPreview({ original, creditAmount })).toBeNull();
  }
  for (const status of ["draft", "void", "paid"] as const) {
    expect(
      invoiceCreditPreview({
        original: { ...original, status },
        creditAmount: -1,
      }),
    ).toBeNull();
  }
  for (const unsupported of [
    { refundedAmount: 1 },
    { creditedAmount: -1 },
    { totalAmount: Number.MAX_SAFE_INTEGER + 1 },
    { paidAmount: -1 },
  ]) {
    expect(
      invoiceCreditPreview({
        original: { ...original, ...unsupported },
        creditAmount: -1,
      }),
    ).toBeNull();
  }
});

test("signed payments reconcile independently by method regardless of row order", async () => {
  await assertProperty(
    "signed payments reconcile independently by method regardless of row order",
    fc.property(
      fc.array(
        fc.record({
          method: fc.constantFrom(...INVOICE_PAYMENT_METHODS),
          amount: fc.oneof(
            fc.integer({ min: 1, max: 100_000_000 }),
            fc.integer({ min: -100_000_000, max: -1 }),
          ),
        }),
      ),
      (rows) => {
        const payments = rows.map((row, i) => ({ ...row, id: String(i) }));
        const summary = invoicePaymentBreakdown(payments);
        expect(summary).toEqual(invoicePaymentBreakdown(payments.toReversed()));
        const gross = (items: typeof rows) => ({
          received: items.reduce(
            (sum, { amount }) => sum + Math.max(0, amount),
            0,
          ),
          refunded: items.reduce(
            (sum, { amount }) => sum + Math.max(0, -amount),
            0,
          ),
        });
        expect(summary).toEqual({
          ...gross(rows),
          methods: INVOICE_PAYMENT_METHODS.flatMap((method) => {
            const selected = rows.filter((item) => item.method === method);
            return selected.length > 0 ? [{ method, ...gross(selected) }] : [];
          }),
        });
      },
    ),
  );
});

test("an entry and its remaining allowance conserve the exact available amount", async () => {
  await assertProperty(
    "an entry and its remaining allowance conserve the exact available amount",
    fc.property(
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      (a, b) => {
        const available = Math.max(a, b);
        const amount = Math.min(a, b);
        const after = invoicePaymentRemainder({ available, amount });
        expect(after).toBe(cents(available - amount));
        expect(invoicePaymentRemainder({ available, amount: available })).toBe(
          cents(0),
        );
        expect(
          invoicePaymentRemainder({ available: amount - 1, amount }),
        ).toBeNull();
      },
    ),
  );
});

test("a preview requires positive whole minor units within a safe allowance", () => {
  for (const invalid of [
    -1,
    0,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(
      invoicePaymentRemainder({ available: invalid, amount: 1 }),
    ).toBeNull();
    expect(
      invoicePaymentRemainder({
        available: Number.MAX_SAFE_INTEGER,
        amount: invalid,
      }),
    ).toBeNull();
  }
});

test("an allocation conserves the available amount regardless of entry order", async () => {
  await assertProperty(
    "an allocation conserves the available amount regardless of entry order",
    fc.property(
      fc.integer({ min: 0, max: 1_000_000 }),
      fc.array(fc.integer({ min: 1, max: 100_000 }), { maxLength: 40 }),
      (available, amounts) => {
        const shares = amounts.map((amount, index) => ({
          id: String(index),
          amount,
        }));
        const difference =
          BigInt(available) -
          amounts.reduce((sum, value) => sum + BigInt(value), 0n);
        const expected = {
          kind: difference < 0n ? "excess" : "remaining",
          amount: cents(Math.abs(Number(difference))),
        } as const;
        expect(invoiceAllocationBalance({ available, shares })).toEqual(
          expected,
        );
        expect(
          invoiceAllocationBalance({ available, shares: shares.toReversed() }),
        ).toEqual(expected);
        expect(
          invoiceAllocationBalance({
            available,
            replacing: shares,
            shares: shares.toReversed(),
          }),
        ).toEqual({ kind: "remaining", amount: cents(available) });
        const first = shares.at(0);
        if (first) {
          expect(
            invoiceAllocationBalance({ available, shares: [...shares, first] }),
          ).toBeNull();
        }
      },
    ),
  );
});

test("incomplete or inexact shares never produce a balance", () => {
  const available = Number.MAX_SAFE_INTEGER;
  for (const amount of [0, -1, 0.5, Number.NaN, available + 1]) {
    expect(
      invoiceAllocationBalance({ available, shares: [{ id: "a", amount }] }),
    ).toBeNull();
  }
  expect(
    invoiceAllocationBalance({
      available,
      replacing: [{ id: "a", amount: 1 }],
      shares: [],
    }),
  ).toBeNull();
  expect(
    invoiceAllocationBalance({ available, shares: [{ id: " ", amount: 1 }] }),
  ).toBeNull();
  expect(
    invoiceAllocationBalance({
      available,
      shares: [
        { id: "a", amount: available },
        { id: "b", amount: 1 },
      ],
    }),
  ).toBeNull();
  expect(
    invoiceAllocationBalance({
      available,
      shares: [{ id: "a", amount: available }],
    }),
  ).toEqual({ kind: "remaining", amount: cents(0) });
});

test("removing one receipt agrees with settlement from the remaining receipts and issued credits", async () => {
  await assertProperty(
    "removing one receipt agrees with settlement from the remaining receipts and issued credits",
    fc.property(
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      (total, received, credited, selected) => {
        const paidAmount = received;
        const amount = Math.min(selected, paidAmount);
        const invoice = {
          status: "sent",
          totalAmount: total,
          creditedAmount: Math.min(total, credited),
        } as const;
        const before = invoicePaymentAmounts({ ...invoice, paidAmount });
        const expected = invoicePaymentAmounts({
          ...invoice,
          paidAmount: paidAmount - amount,
        });
        expect(invoicePaymentReversal({ ...before, amount })).toEqual({
          paidAmount: expected.paidAmount,
          outstandingAmount: expected.outstandingAmount,
          excessAmount:
            expected.settlement.kind === "overpaid"
              ? expected.settlement.refundAmount
              : cents(0),
        });
      },
    ),
  );
});

test("void previews require a coherent receipt and balance in safe minor units", () => {
  const paid = {
    paidAmount: 100,
    amount: 50,
    outstandingAmount: 0,
    settlement: { kind: "paid" },
  } as const;
  for (const amount of [
    0,
    -1,
    0.5,
    101,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    expect(invoicePaymentReversal({ ...paid, amount })).toBeNull();
  }
  for (const snapshot of [
    { ...paid, settlement: { kind: "open" } },
    { ...paid, settlement: { kind: "credited" } },
    { ...paid, settlement: { kind: "overpaid", refundAmount: cents(101) } },
    { ...paid, settlement: { kind: "overpaid", refundAmount: cents(0) } },
    { ...paid, outstandingAmount: 1 },
    { ...paid, outstandingAmount: -1, settlement: { kind: "open" } },
    {
      ...paid,
      outstandingAmount: Number.MAX_SAFE_INTEGER,
      settlement: { kind: "open" },
    },
  ] as const) {
    expect(invoicePaymentReversal(snapshot)).toBeNull();
  }
});

test("a refund void keeps the other recorded amounts and the full credit reconciled", async () => {
  await assertProperty(
    "a refund void keeps the other recorded amounts and the full credit reconciled",
    fc.property(
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      (totalAmount, recorded, selected) => {
        const recordedAmount = Math.min(totalAmount, recorded);
        const amount = Math.min(recordedAmount, selected);
        const projected = invoiceRefundReversal({
          totalAmount,
          recordedAmount,
          amount,
        });
        const expected = invoicePaymentAmounts({
          totalAmount: -totalAmount,
          paidAmount: recordedAmount - amount,
          status: "sent",
          creditedAmount: 0,
        });
        expect(projected).toEqual({
          recordedAmount: expected.paidAmount,
          unrecordedAmount: expected.outstandingAmount,
        });
      },
    ),
  );
});

test("refund reversals require a whole positive amount within the recorded credit", () => {
  const valid = { totalAmount: 1500, recordedAmount: 700, amount: 350 };
  for (const change of [
    { totalAmount: 699 },
    { totalAmount: Number.MAX_SAFE_INTEGER + 1 },
    { recordedAmount: 700.1 },
    { amount: 0 },
    { amount: 701 },
  ]) {
    expect(invoiceRefundReversal({ ...valid, ...change })).toBeNull();
  }
});

test("payment days partition signed receipts and refunds in calendar order", async () => {
  await assertProperty(
    "payment days partition signed receipts and refunds in calendar order",
    fc.property(
      fc.array(
        fc.record({
          paidOn: fc.constantFrom("2024-02-29", "2024-02-01", "2024-02-20"),
          method: fc.constantFrom(...INVOICE_PAYMENT_METHODS),
          amount: fc.oneof(
            fc.integer({ min: 1, max: 100_000_000 }),
            fc.integer({ min: -100_000_000, max: -1 }),
          ),
        }),
      ),
      (rows) => {
        const payments = rows.map((row, i) => ({ ...row, id: String(i) }));
        const summary = invoicePaymentDays(payments);
        expect(summary).toEqual(invoicePaymentDays(payments.toReversed()));
        const dates = [...new Set(rows.map(({ paidOn }) => paidOn))].toSorted();
        expect(summary?.days.map(({ paidOn }) => paidOn)).toEqual(dates);
        for (const { paidOn, ...amounts } of summary?.days ?? []) {
          const selected = payments.filter((row) => row.paidOn === paidOn);
          expect(invoicePaymentBreakdown(selected)).toEqual(amounts);
        }
      },
    ),
  );
});
