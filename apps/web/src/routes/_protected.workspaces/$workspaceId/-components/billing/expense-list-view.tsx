import { useState } from "react";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { PlusIcon } from "@stll/ui/icons";

import { ExpenseForm } from "@/components/billing/expense-form";
import type { ExpenseFormValues } from "@/components/billing/expense-form";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { isVersionConflict } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { isNonEmptyPatch } from "@/lib/mutation-command";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { expensesQueryRoot } from "@/lib/resource-query-roots.logic";
import {
  type SeenExpense,
  useCreateExpense,
  useDeleteExpense,
  useUpdateExpense,
} from "@/lib/workspaces/mutations/expenses";
import { expensesOptions } from "@/lib/workspaces/queries/expenses";
import { ExpenseRow } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/expense-row";
import { useMatterNameMap } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/matter-name-map";

import { changedExpenseValues } from "./expense-form.logic";
import { ExpenseListFrame } from "./expense-row.pending";

type ExpenseListViewProps = {
  grant: BillingReadGrant;
  workspaceId: string;
  dateFrom: string;
  dateTo: string;
  matterId?: string;
};

type Expense = Awaited<
  ReturnType<NonNullable<ReturnType<typeof expensesOptions>["queryFn"]>>
>[number];

type EditedExpense = {
  /** As last read for the form: a live update must not look edited. */
  opened: Expense;
  /** What the person had changed when the expense was read again. */
  kept?: Partial<ExpenseFormValues>;
  /** What someone else has changed since the form first opened. */
  stored?: Partial<ExpenseFormValues>;
  /** Approved or deleted meanwhile: only what was typed is left. */
  closed?: boolean;
};

const formValuesOf = (expense: Expense): ExpenseFormValues => ({
  matterId: expense.matterId ?? "",
  dateIncurred: expense.dateIncurred,
  money: { amount: expense.amount, currency: expense.currency },
  category: expense.category,
  description: expense.description,
  billable: expense.billable,
  markup: expense.markup,
});

export const ExpenseListView = ({
  grant,
  workspaceId,
  dateFrom,
  dateTo,
  matterId,
}: ExpenseListViewProps) => {
  const t = useTranslations();
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<EditedExpense | null>(null);
  const editingId = editing?.opened.id ?? null;
  const queryClient = useQueryClient();
  const timezoneId = Temporal.Now.timeZoneId();

  const listOptions = expensesOptions(grant, {
    workspaceId,
    filters: { dateFrom, dateTo, ...(matterId ? { matterId } : {}) },
  });
  const { data: expenses } = useSuspenseQuery(listOptions);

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

  const handleDelete = async (seen: SeenExpense) =>
    await deleteExpense.mutateAsync({ workspaceId, seen });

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

  /** The draft as stored now, wherever it went; undefined once it is none. */
  const readDraft = async (id: string) =>
    queryClient
      .getQueryData(listOptions.queryKey)
      ?.find((expense) => expense.id === id) ??
    // Outside the shown days, or on another work item.
    (
      await queryClient.fetchQuery({
        ...expensesOptions(grant, {
          workspaceId,
          filters: { status: BILLING_STATUS.DRAFT },
        }),
        staleTime: 0,
      })
    ).find((expense) => expense.id === id);

  /** The expense changed under the form: its new values, and what was typed. */
  const reopenEdit = async (
    edited: EditedExpense,
    values: ExpenseFormValues,
  ) => {
    const read = await Result.tryPromise({
      try: async () => await readDraft(edited.opened.id),
      catch: (error: unknown): unknown => error,
    });
    if (!owner.isCurrent()) {
      return;
    }
    if (Result.isError(read)) {
      notifyUserError(read.error, t("billing.failedToSave"));
      return;
    }
    const current = read.value;
    if (current?.status !== BILLING_STATUS.DRAFT) {
      setEditing({ ...edited, closed: true });
      return;
    }
    const before = formValuesOf(edited.opened);
    const now = formValuesOf(current);
    setEditing({
      opened: current,
      kept: changedExpenseValues(before, values),
      stored: { ...edited.stored, ...changedExpenseValues(before, now) },
    });
  };

  const handleEdit = async (values: ExpenseFormValues) => {
    if (editing === null || !owner.isCurrent()) {
      return;
    }
    const { opened } = editing;
    // A work item the person cannot see is "" in the form both times, so it
    // is never sent.
    const changed = changedExpenseValues(formValuesOf(opened), values);
    if (!isNonEmptyPatch(changed)) {
      setEditing(null);
      return;
    }
    await save.run(async () => {
      const result = await Result.tryPromise({
        try: async () =>
          await updateExpense.mutateAsync({
            workspaceId,
            seen: { id: opened.id, updatedAt: opened.updatedAt },
            ...changed,
          }),
        catch: (error: unknown): unknown => error,
      });
      const conflict =
        Result.isError(result) && isVersionConflict(result.error);
      if (conflict) {
        notifyUserProblem("expected", t("billing.quickEntry.changed"));
      }
      if (!owner.isCurrent()) {
        return;
      }
      if (Result.isOk(result)) {
        setEditing(null);
      } else if (conflict) {
        // The refusal read the list again; the form goes on from there.
        await reopenEdit(editing, values);
      }
    });
  };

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
                onEdit={() => setEditing({ opened: expense })}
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
            setEditing(null);
          }
        }}
        open={editing !== null}
      >
        <DialogPopup aria-label={t("billing.editEntry")} className="max-w-md">
          <div className="p-4">
            <DialogTitle className="mb-4" size="sm">
              {t("billing.editEntry")}
            </DialogTitle>
            {editing !== null && (
              <ExpenseForm
                contextState={
                  editing.opened.matterReference?.type === "unavailable"
                    ? "unavailable"
                    : "available"
                }
                defaultValues={formValuesOf(editing.opened)}
                editedValues={editing.kept}
                storedValues={editing.stored}
                refusal={
                  editing.closed === true
                    ? t("billing.quickEntry.noLongerDraft")
                    : undefined
                }
                key={editing.opened.updatedAt}
                busy={save.pending}
                onCancel={() => setEditing(null)}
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
