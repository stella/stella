import { useState } from "react";

import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import type { ExpenseCategory, TimeEntryStatus } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { PencilIcon, TrashIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { EntryRow } from "@/components/billing/entry-row";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { usePermissions } from "@/hooks/use-permissions";
import { writtenUnlessChanged } from "@/lib/errors/api";
import { describeUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import type { SeenExpense } from "@/lib/workspaces/mutations/expenses";

import { useExpenseCategoryLabel } from "./use-expense-category-label";

type Expense = SeenExpense & {
  amount: number;
  currency: string;
  category: ExpenseCategory;
  description: string;
  billable: boolean;
  status: TimeEntryStatus;
  userId: string | null;
  userName: string | null;
};

type ExpenseRowProps = {
  expense: Expense;
  /** The work item it was recorded on; null while that is not known. */
  workItem: string | null;
  onEdit: () => void;
  onDelete: (seen: SeenExpense) => Promise<unknown>;
};

export const ExpenseRow = ({
  expense,
  workItem,
  onEdit,
  onDelete,
}: ExpenseRowProps) => {
  const t = useTranslations();
  const canUpdateExpense = usePermissions({ expense: ["update"] });
  const mayDeleteExpenses = usePermissions({ expense: ["delete"] });
  const approvesExpenses = usePermissions({ expense: ["approve"] });
  const userId = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.id,
  });
  // The API deletes a draft for whoever recorded it or an approver.
  const canDeleteExpense =
    mayDeleteExpenses && (approvesExpenses || expense.userId === userId);
  // The question is about the expense it named, whatever changes meanwhile.
  const [asked, setAsked] = useState(expense);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const categoryLabel = useExpenseCategoryLabel();
  const category = categoryLabel(expense.category);
  const description = expense.description.trim();
  const title = description === "" ? category : description;
  const details = [
    workItem,
    description === "" ? null : category,
    // Whose expense it is matters only where it is not the reader's own.
    expense.userId === userId ? null : expense.userName,
    expense.billable ? null : t("billing.nonBillable"),
    // A draft is the usual state here; any other says why the row is fixed.
    expense.status === BILLING_STATUS.DRAFT
      ? null
      : t(`billing.statuses.${expense.status}`),
  ].filter((detail) => detail !== null);
  const amount = formatCurrencyAmount(expense.amount, expense.currency);
  const isDraft = expense.status === BILLING_STATUS.DRAFT;
  const deleteLabel = t("billing.expenses.deleteExpense");

  return (
    <>
      <EntryRow
        actions={[
          ...(isDraft && canUpdateExpense
            ? [
                {
                  label: t("common.edit"),
                  icon: <PencilIcon />,
                  onClick: onEdit,
                },
              ]
            : []),
          ...(isDraft && canDeleteExpense
            ? [
                {
                  label: deleteLabel,
                  icon: <TrashIcon />,
                  onClick: () => {
                    setAsked(expense);
                    setConfirmingDelete(true);
                  },
                  variant: "destructive" as const,
                },
              ]
            : []),
        ]}
        details={details}
        figure={amount}
        frame="plain"
        name={title}
        title={
          <TruncatedText lines={2} render={<BidiText as="p" />}>
            {title}
          </TruncatedText>
        }
      />
      <DestructiveConfirm
        cancelLabel={t("common.cancel")}
        confirmLabel={deleteLabel}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        description={t("billing.expenses.deleteConsequence", {
          amount: formatCurrencyAmount(asked.amount, asked.currency),
        })}
        onConfirm={async () => {
          const outcome = await writtenUnlessChanged(
            async () => await onDelete(asked),
          );
          if (outcome === "changed") {
            // The question was about the old values; the row shows the new.
            notifyUserProblem("expected", t("billing.quickEntry.changed"));
          }
          return "done";
        }}
        onOpenChange={setConfirmingDelete}
        open={confirmingDelete}
        title={t("common.deleteNamedTitle", {
          name: asked.description.trim() || categoryLabel(asked.category),
        })}
      />
    </>
  );
};
