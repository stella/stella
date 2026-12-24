import { useState } from "react";

import { useSuspenseQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { PlusIcon } from "@stll/ui/icons";

import { ExpenseForm } from "@/components/billing/expense-form";
import type { ExpenseFormValues } from "@/components/billing/expense-form";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { useSharedFlight } from "@/hooks/use-single-flight";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import {
  useCreateExpense,
  useDeleteExpense,
  useUpdateExpense,
} from "@/lib/workspaces/mutations/expenses";
import { expensesOptions } from "@/lib/workspaces/queries/expenses";
import { ExpenseRow } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/expense-row";
import { useMatterNameMap } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/matter-name-map";

import { ExpenseListFrame } from "./expense-row.pending";

type ExpenseListViewProps = {
  grant: BillingReadGrant;
  workspaceId: string;
  dateFrom: string;
  dateTo: string;
  matterId?: string;
};

export const ExpenseListView = ({
  grant,
  workspaceId,
  dateFrom,
  dateTo,
  matterId,
}: ExpenseListViewProps) => {
  const t = useTranslations();
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const timezoneId = Temporal.Now.timeZoneId();

  const { data: expenses } = useSuspenseQuery(
    expensesOptions(grant, {
      workspaceId,
      filters: { dateFrom, dateTo, ...(matterId ? { matterId } : {}) },
    }),
  );

  const matterNameMap = useMatterNameMap(workspaceId);

  const saveKey = (id: string) => [
    ...expensesQueryRoot(workspaceId),
    "saveExpense",
    id,
  ];
  const createExpense = useCreateExpense(saveKey("new"));
  const owner = useAsyncOwner(
    JSON.stringify([workspaceId, formOpen, editingId]),
  );
  const save = useSharedFlight(saveKey(editingId ?? "new"));
  const updateExpense = useUpdateExpense();
  const deleteExpense = useDeleteExpense();

  const totalsByCurrency = (() => {
    if (expenses.length === 0) {
      return [];
    }
    const map = new Map<string, number>();
    for (const e of expenses) {
      map.set(e.currency, (map.get(e.currency) ?? 0) + e.amount);
    }
    return Array.from(map, ([currency, amount]) => ({
      currency,
      amount,
    }));
  })();

  const editingExpense = editingId
    ? expenses.find((e) => e.id === editingId)
    : null;

  // Validation can finish after the dialog has been replaced. Only its
  // current visit may start a write or dismiss the editor.
  const handleCreate = async (values: ExpenseFormValues) => {
    if (!owner.isCurrent()) {
      return;
    }
    await save.run(async () => {
      const result = await Result.tryPromise(
        async () =>
          await createExpense.mutateAsync({
            workspaceId,
            ...values,
            timezoneId,
          }),
      );
      if (Result.isOk(result) && owner.isCurrent()) {
        setFormOpen(false);
      }
    });
  };

  const handleEdit = async ({
    matterId: selectedId,
    ...values
  }: ExpenseFormValues) => {
    if (!editingId || !owner.isCurrent()) {
      return;
    }
    const id = editingId;
    await save.run(async () => {
      const result = await Result.tryPromise(
        async () =>
          await updateExpense.mutateAsync({
            workspaceId,
            id,
            ...values,
            ...(editingExpense?.matterReference?.type === "unavailable" &&
            selectedId === ""
              ? {}
              : { matterId: selectedId }),
          }),
      );
      if (Result.isOk(result) && owner.isCurrent()) {
        setEditingId(null);
      }
    });
  };

  const handleDelete = async (id: string) =>
    await deleteExpense.mutateAsync({ workspaceId, id });

  return (
    <ExpenseListFrame
      totals={totalsByCurrency.map(({ currency, amount }) => (
        <span className="text-sm font-medium tabular-nums" key={currency}>
          {`${t("billing.total")}: ${formatCurrencyAmount(amount, currency)}`}
        </span>
      ))}
      actions={
        <Button onClick={() => setFormOpen(true)} size="sm" variant="outline">
          <PlusIcon className="size-4" />
          {t("billing.addEntry")}
        </Button>
      }
    >
      {/* Expenses list */}
      {expenses.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {expenses.map((expense) => {
            let matterName = t("common.unavailable");
            if (expense.matterReference?.type !== "unavailable") {
              matterName =
                expense.matterId === null
                  ? t("common.matter")
                  : (matterNameMap.get(expense.matterId) ??
                    t("workspaces.defaultName"));
            }
            return (
              <ExpenseRow
                expense={expense}
                key={expense.id}
                matterName={matterName}
                onDelete={handleDelete}
                onEdit={setEditingId}
              />
            );
          })}
        </div>
      ) : (
        <div className="text-muted-foreground py-8 text-center text-sm">
          {t("billing.expenses.noExpenses")}
        </div>
      )}

      {/* Create dialog */}
      <Dialog onOpenChange={setFormOpen} open={formOpen}>
        <DialogPopup aria-label={t("billing.addEntry")} className="max-w-md">
          <div className="p-4">
            <DialogTitle className="mb-4" size="sm">
              {t("billing.addEntry")}
            </DialogTitle>
            <ExpenseForm
              defaultValues={{ dateIncurred: dateFrom }}
              busy={save.pending}
              onCancel={() => setFormOpen(false)}
              onSubmit={handleCreate}
              timezoneId={timezoneId}
              workspaceId={workspaceId}
            />
          </div>
        </DialogPopup>
      </Dialog>

      {/* Edit dialog */}
      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setEditingId(null);
          }
        }}
        open={editingId !== null}
      >
        <DialogPopup aria-label={t("billing.editEntry")} className="max-w-md">
          <div className="p-4">
            <DialogTitle className="mb-4" size="sm">
              {t("billing.editEntry")}
            </DialogTitle>
            {editingExpense && (
              <ExpenseForm
                contextState={
                  editingExpense.matterReference?.type === "unavailable"
                    ? "unavailable"
                    : "available"
                }
                defaultValues={{
                  matterId: editingExpense.matterId ?? "",
                  dateIncurred: editingExpense.dateIncurred,
                  amount: editingExpense.amount,
                  currency: editingExpense.currency,
                  category: editingExpense.category,
                  description: editingExpense.description,
                  billable: editingExpense.billable,
                  markup: editingExpense.markup,
                }}
                busy={save.pending}
                onCancel={() => setEditingId(null)}
                onSubmit={handleEdit}
                timezoneId={timezoneId}
                workspaceId={workspaceId}
              />
            )}
          </div>
        </DialogPopup>
      </Dialog>
    </ExpenseListFrame>
  );
};
