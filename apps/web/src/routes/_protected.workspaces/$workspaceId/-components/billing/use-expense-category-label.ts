import { useTranslations } from "use-intl";

import type { ExpenseCategory } from "@stll/api-contract";

/** What kind of expense it is, in the reader's words. */
export const useExpenseCategoryLabel = () => {
  const t = useTranslations("billing.expenses.categories");
  const labels = {
    courier: t("courier"),
    expert_witness: t("expert_witness"),
    filing_fee: t("filing_fee"),
    other: t("other"),
    printing: t("printing"),
    travel: t("travel"),
  } as const satisfies Record<ExpenseCategory, string>;
  return (category: ExpenseCategory) => labels[category];
};
