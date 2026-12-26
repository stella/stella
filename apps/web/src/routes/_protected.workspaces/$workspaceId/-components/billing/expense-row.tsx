import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { PencilIcon, TrashIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { usePermissions } from "@/hooks/use-permissions";
import { writtenUnlessChanged } from "@/lib/errors/api";
import { describeUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import type { SeenExpense } from "@/lib/workspaces/mutations/expenses";

import { ExpenseRowFrame } from "./expense-row.pending";

type Expense = SeenExpense & {
  dateIncurred: string;
  amount: number;
  currency: string;
  category: string;
  description: string;
  billable: boolean;
  markup: number;
  status: string;
  userId: string | null;
  userName: string | null;
};

type ExpenseRowProps = {
  expense: Expense;
  matterName: string;
  onEdit: () => void;
  onDelete: (seen: SeenExpense) => Promise<unknown>;
};

type ExpenseStatusStyleKey = "draft" | "approved" | "billed" | "written_off";

const STATUS_STYLES: Record<ExpenseStatusStyleKey, string> = {
  draft: "bg-muted text-muted-foreground",
  approved: "bg-success/10 text-success dark:text-success",
  billed: "bg-accent text-foreground",
  written_off: "bg-destructive/10 text-destructive dark:text-destructive",
};

const isExpenseStatusStyleKey = (key: string): key is ExpenseStatusStyleKey =>
  Object.hasOwn(STATUS_STYLES, key);

export const ExpenseRow = ({
  expense,
  matterName,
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
  const categoryLabel = {
    filing_fee: t("billing.expenses.categories.filing_fee"),
    expert_witness: t("billing.expenses.categories.expert_witness"),
    travel: t("billing.expenses.categories.travel"),
    printing: t("billing.expenses.categories.printing"),
    courier: t("billing.expenses.categories.courier"),
    other: t("billing.expenses.categories.other"),
  }[expense.category];

  return (
    <ExpenseRowFrame
      trailingValue={
        <span className="shrink-0 text-sm tabular-nums">
          {formatCurrencyAmount(expense.amount, expense.currency)}
        </span>
      }
      actions={
        <div className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          {expense.status === "draft" && canUpdateExpense && (
            <Button
              aria-label={t("common.edit")}
              className="size-7"
              onClick={onEdit}
              size="icon"
              variant="ghost"
            >
              <PencilIcon className="size-3.5" />
            </Button>
          )}
          {expense.status === "draft" && canDeleteExpense && (
            <DestructiveConfirm
              cancelLabel={t("common.cancel")}
              confirmLabel={t("billing.expenses.deleteExpense")}
              description={t("billing.expenses.deleteConsequence", {
                amount: formatCurrencyAmount(expense.amount, expense.currency),
              })}
              describeFailure={(error) =>
                describeUserError(error, t("errors.actionFailed"))
              }
              onConfirm={async () => {
                const outcome = await writtenUnlessChanged(
                  async () => await onDelete(expense),
                );
                if (outcome === "changed") {
                  // The question was about the old values; the row shows the new.
                  notifyUserProblem(
                    "expected",
                    t("billing.quickEntry.changed"),
                  );
                }
                return "done";
              }}
              title={t("common.deleteNamedTitle", {
                name: expense.description || (categoryLabel ?? matterName),
              })}
              trigger={
                <Button
                  aria-label={t("billing.expenses.deleteExpense")}
                  className="size-7"
                  size="icon"
                  variant="destructive-ghost"
                >
                  <TrashIcon className="size-3.5" />
                </Button>
              }
            />
          )}
        </div>
      }
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <TruncatedText
            className="text-sm font-medium"
            render={<BidiText as="span" />}
          >
            {matterName}
          </TruncatedText>
          <span className="bg-muted text-muted-foreground text-3xs shrink-0 rounded-sm px-1.5 py-0.5">
            {categoryLabel}
          </span>
          {!expense.billable && (
            <span className="bg-muted text-muted-foreground text-3xs shrink-0 rounded-sm px-1.5 py-0.5">
              {t("billing.nonBillable")}
            </span>
          )}
          <span
            className={cn(
              "text-3xs shrink-0 rounded-sm px-1.5 py-0.5",
              isExpenseStatusStyleKey(expense.status)
                ? STATUS_STYLES[expense.status]
                : STATUS_STYLES.draft,
            )}
          >
            {
              {
                draft: t("billing.statuses.draft"),
                approved: t("billing.statuses.approved"),
                billed: t("billing.statuses.billed"),
                written_off: t("billing.statuses.written_off"),
              }[expense.status]
            }
          </span>
        </div>
        {expense.description && (
          <TruncatedText
            className="text-muted-foreground text-xs"
            render={<p />}
          >
            {expense.description}
          </TruncatedText>
        )}
      </div>
    </ExpenseRowFrame>
  );
};
