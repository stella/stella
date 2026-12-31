import * as v from "valibot";

import { moneySchema, moneyTextSchema } from "@stll/api-contract/billing-money";

const timeEntryMoney = v.looseObject({ rateAtEntry: v.nullable(moneySchema) });
export const timeEntryMoneyResponse = timeEntryMoney;
export const timeEntryPageMoneyResponse = v.looseObject({
  items: v.array(timeEntryMoney),
});
export const contactMoneyResponse = v.looseObject({
  defaultHourlyRate: v.nullable(moneySchema),
});
export const expenseMoneyResponse = v.looseObject({
  items: v.array(v.looseObject({ amount: moneySchema, markup: moneySchema })),
});
export const rateResolutionMoneyResponse = v.looseObject({
  hourlyRate: v.nullable(moneySchema),
});
export const rateEntryMoneyResponse = v.looseObject({
  items: v.array(v.looseObject({ hourlyRate: moneySchema })),
});
const arrangementMoney = v.looseObject({
  flatFeeAmount: v.nullable(moneySchema),
  capAmount: v.nullable(moneySchema),
});
export const arrangementMoneyResponse = v.looseObject({
  arrangement: v.nullable(arrangementMoney),
});
export const updatedArrangementMoneyResponse = arrangementMoney;
export const arrangementSummaryMoneyResponse = v.looseObject({
  summary: v.nullable(
    v.looseObject({
      billedAmount: v.optional(moneyTextSchema),
      approvedAmount: v.optional(moneyTextSchema),
      totalAmount: v.optional(moneyTextSchema),
      capAmount: v.optional(moneyTextSchema),
      remainingWipCapAmount: v.optional(moneyTextSchema),
      remainingInvoiceCapAmount: v.optional(moneyTextSchema),
    }),
  ),
});
const totals = v.looseObject({
  netAmountMinor: moneySchema,
  vatAmountMinor: moneySchema,
  grossAmountMinor: moneySchema,
  vatBreakdown: v.array(
    v.looseObject({
      netAmountMinor: moneySchema,
      vatAmountMinor: moneySchema,
      grossAmountMinor: moneySchema,
    }),
  ),
});
// An overpaid settlement names the refund the client is owed.
const invoiceSettlement = v.looseObject({
  refundAmount: v.optional(moneySchema),
});
const invoiceAmounts = {
  totalAmount: moneySchema,
  paidAmount: moneySchema,
  outstandingAmount: moneySchema,
  settlement: invoiceSettlement,
};
const invoiceLine = v.looseObject({
  unitPrice: moneySchema,
  netAmount: moneySchema,
  vatAmount: moneySchema,
  grossAmount: moneySchema,
  recordedUnitPrice: v.nullable(moneySchema),
  recordedNetAmount: v.nullable(moneySchema),
});
const payment = v.looseObject({ amount: moneySchema });
const invoiceTime = v.looseObject({ rateAtEntry: moneySchema });
const invoiceExpense = v.looseObject({
  amount: moneySchema,
  markup: moneySchema,
});
export const invoiceListMoneyResponse = v.looseObject({
  items: v.array(
    v.looseObject({
      ...invoiceAmounts,
      matterShare: moneySchema,
      flatFeeAmount: v.nullable(moneySchema),
    }),
  ),
});
const advanceDeduction = v.looseObject({
  amount: moneySchema,
  buckets: v.array(
    v.looseObject({
      netAmountMinor: moneySchema,
      vatAmountMinor: moneySchema,
      grossAmountMinor: moneySchema,
    }),
  ),
});
const deductibleAdvance = v.looseObject({
  totalAmount: moneySchema,
  paidAmount: moneySchema,
  deductedAmount: moneySchema,
  deductibleAmount: moneySchema,
});
const previewBalance = v.looseObject({
  outstandingAmount: moneySchema,
  excessAmount: moneySchema,
});
export const invoiceDetailMoneyResponse = v.looseObject({
  originalInvoice: v.nullable(
    v.looseObject({
      creditPreview: v.nullable(
        v.looseObject({
          current: previewBalance,
          projected: previewBalance,
        }),
      ),
    }),
  ),
  ...invoiceAmounts,
  refundedAmount: moneySchema,
  refundLimit: v.nullable(moneySchema),
  creditNotes: v.looseObject({
    rows: v.optional(v.array(v.looseObject({ refundedAmount: moneySchema }))),
  }),
  netAmount: moneySchema,
  vatAmount: moneySchema,
  flatFeeAmount: v.nullable(moneySchema),
  timeEntries: v.array(invoiceTime),
  expenses: v.array(invoiceExpense),
  lines: v.array(invoiceLine),
  advanceDeductions: v.array(advanceDeduction),
  deductibleAdvances: v.looseObject({
    rows: v.optional(v.array(deductibleAdvance)),
  }),
  deductedBy: v.looseObject({
    rows: v.optional(v.array(v.looseObject({ amount: moneySchema }))),
  }),
  totals,
  payments: v.array(payment),
});
export const invoicePaymentMoneyResponse = payment;
export const invoicePaymentsMoneyResponse = v.looseObject({
  paidAmount: moneySchema,
  outstandingAmount: moneySchema,
  settlement: invoiceSettlement,
  items: v.array(payment),
});
export const invoiceLineMoneyResponse = v.looseObject({ totals });
export const invoiceTotalMoneyResponse = v.looseObject({
  totalAmount: moneySchema,
});
const prefill = v.looseObject({
  flatFeeAmount: v.nullable(moneySchema),
  timeEntries: v.array(invoiceTime),
  expenses: v.array(invoiceExpense),
});
export const invoicePrefillMoneyResponse = prefill;
export const clientInvoicePrefillMoneyResponse = v.looseObject({
  matters: v.array(v.looseObject({ prefill })),
});

export const createdInvoiceMoneyResponse = v.looseObject({
  totalAmount: v.nullable(moneySchema),
});
