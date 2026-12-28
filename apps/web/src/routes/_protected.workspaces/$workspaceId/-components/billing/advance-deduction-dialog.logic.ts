import { panic } from "better-result";

import { invoiceAllocationBalance } from "@stll/invoicing/payment-amounts";
import {
  formatLocaleMinorUnitsInput,
  type LocaleInputText,
  parseLocaleMinorUnits,
} from "@stll/money";

/** A paid advance the draft can deduct, as the invoice read lists it. */
type DeductibleAdvance = {
  id: string;
  /** The most this draft may deduct: paid, less what other invoices deduct. */
  deductibleAmount: number;
};

/** What the draft deducts from one advance now. */
export type CurrentDeduction = {
  advanceInvoiceId: string;
  amount: number;
};

/** Whether an advance is deducted, and by how much. */
export type AdvanceDeductionChoice =
  { type: "deduct"; input: LocaleInputText } | { type: "skip" };

export type DeductionAmountProblem =
  "invalid_format" | "not_positive" | "more_than_deductible";

export type AdvanceDeductionInput = {
  advanceInvoiceId: string;
  amount: number;
};

type ChoicesOptions = {
  advances: readonly DeductibleAdvance[];
  current: readonly CurrentDeduction[];
  currency: string;
  locale: string;
};

/**
 * The choices a dialog opens with: an advance the draft already deducts keeps
 * its amount; the others are left out until chosen.
 */
export const initialDeductionChoices = ({
  advances,
  current,
  currency,
  locale,
}: ChoicesOptions): ReadonlyMap<string, AdvanceDeductionChoice> => {
  const amounts = new Map(
    current.map((deduction) => [deduction.advanceInvoiceId, deduction.amount]),
  );
  return new Map(
    advances.map((advance) => {
      const amount = amounts.get(advance.id);
      return [
        advance.id,
        amount === undefined
          ? { type: "skip" }
          : {
              type: "deduct",
              input: formatLocaleMinorUnitsInput({
                amountCents: amount,
                currency,
                locale,
              }),
            },
      ] as const;
    }),
  );
};

type DeductChoiceOptions = {
  advance: DeductibleAdvance;
  currency: string;
  locale: string;
};

/** Choosing to deduct an advance offers everything it has left. */
export const deductChoiceFor = ({
  advance,
  currency,
  locale,
}: DeductChoiceOptions): AdvanceDeductionChoice => ({
  type: "deduct",
  input: formatLocaleMinorUnitsInput({
    amountCents: advance.deductibleAmount,
    currency,
    locale,
  }),
});

type DeductionsResult =
  | { type: "ok"; deductions: AdvanceDeductionInput[] }
  | {
      type: "invalid";
      advanceInvoiceId: string;
      problem: DeductionAmountProblem;
    };

type DeductionsOptions = {
  advances: readonly DeductibleAdvance[];
  choices: ReadonlyMap<string, AdvanceDeductionChoice>;
  currency: string;
  locale: string;
};

/**
 * The full `advanceDeductions` set the update replaces the draft's with, in
 * advance order. An amount is typed in major units of the invoice currency
 * and may not exceed what the advance has left; an empty set removes them.
 */
export const advanceDeductionsOf = ({
  advances,
  choices,
  currency,
  locale,
}: DeductionsOptions): DeductionsResult => {
  const deductions: AdvanceDeductionInput[] = [];
  for (const advance of advances) {
    const choice = choices.get(advance.id) ?? { type: "skip" };
    switch (choice.type) {
      case "skip":
        break;
      case "deduct": {
        const amount = parseLocaleMinorUnits({
          amount: choice.input,
          currency,
          locale,
        });
        if (amount.isErr()) {
          return {
            type: "invalid",
            advanceInvoiceId: advance.id,
            problem: "invalid_format",
          };
        }
        if (amount.value <= 0) {
          return {
            type: "invalid",
            advanceInvoiceId: advance.id,
            problem: "not_positive",
          };
        }
        if (amount.value > advance.deductibleAmount) {
          return {
            type: "invalid",
            advanceInvoiceId: advance.id,
            problem: "more_than_deductible",
          };
        }
        deductions.push({
          advanceInvoiceId: advance.id,
          amount: amount.value,
        });
        break;
      }
      default:
        choice satisfies never;
        return panic("Unknown advance deduction choice");
    }
  }
  return { type: "ok", deductions };
};

/** Whether the choices differ from those the dialog opened with. */
export const deductionChoicesChanged = (
  initial: ReadonlyMap<string, AdvanceDeductionChoice>,
  choices: ReadonlyMap<string, AdvanceDeductionChoice>,
): boolean =>
  [...choices].some(([advanceId, choice]) => {
    const before = initial.get(advanceId);
    return before === undefined
      ? choice.type !== "skip"
      : JSON.stringify(before) !== JSON.stringify(choice);
  });

const shareOf = ({ advanceInvoiceId, amount }: CurrentDeduction) => ({
  id: advanceInvoiceId,
  amount,
});

type AdvanceBalanceOptions = {
  totalAmount: number;
  totals: { grossAmountMinor: number };
  advanceDeductions: readonly CurrentDeduction[];
};

/**
 * The draft total already has each grouped advance taken off. Add back
 * those issued amounts before replacing the set. This checks gross only;
 * the server still allocates and checks the net and VAT of each bucket.
 */
export const advanceBalance = (
  invoice: AdvanceBalanceOptions,
  deductions: readonly AdvanceDeductionInput[],
) => {
  if (invoice.totalAmount !== invoice.totals.grossAmountMinor) {
    return null;
  }
  return invoiceAllocationBalance({
    available: invoice.totalAmount,
    replacing: invoice.advanceDeductions.map(shareOf),
    shares: deductions.map(shareOf),
  });
};
