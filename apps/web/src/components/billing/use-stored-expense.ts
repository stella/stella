import { useTranslations } from "use-intl";

import type { ExpenseFormValues } from "@/components/billing/expense-form";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { storedChange } from "@/components/billing/stored-now.logic";
import { useFormatter } from "@/i18n/formatting-context";

type UseStoredExpenseOptions = {
  stored: Partial<ExpenseFormValues> | undefined;
  edited: Partial<ExpenseFormValues> | undefined;
  /** An amount that does not read as one is left out. */
  current: Partial<ExpenseFormValues>;
  take: {
    [Field in keyof ExpenseFormValues]: (
      value: ExpenseFormValues[Field],
    ) => void;
  };
};

/** The expense fields two people changed, with what the other stored. */
export const useStoredExpense = ({
  stored,
  edited,
  current,
  take,
}: UseStoredExpenseOptions) => {
  const t = useTranslations("billing");
  const format = useFormatter();
  const change = <Field extends keyof ExpenseFormValues>(
    field: Field,
    text: (value: ExpenseFormValues[Field]) => string,
  ) =>
    storedChange({
      stored: stored?.[field],
      edited: edited?.[field],
      current: current[field],
      text,
      take: take[field],
    });
  return {
    // The picker names the work item.
    matterId: change("matterId", (id) => id),
    dateIncurred: change("dateIncurred", (date) =>
      format.dateTime(plainDateEpoch(date), MEDIUM_DATE),
    ),
    money: storedChange({
      stored: stored?.money,
      edited: edited?.money,
      current: current.money,
      text: ({ amount, currency }) => formatCurrencyAmount(amount, currency),
      take: take.money,
      same: (a, b) => a.amount === b.amount && a.currency === b.currency,
    }),
    category: change("category", (category) =>
      t(`expenses.categories.${category}`),
    ),
    description: change("description", (text) => text),
    billable: change("billable", (billable) =>
      t(billable ? "billable" : "nonBillable"),
    ),
    markup: change(
      "markup",
      (percent) => `${t("expenses.markup")} ${format.number(percent)}`,
    ),
  };
};
