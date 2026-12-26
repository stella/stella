import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "@stll/ui/dialog";
import { PlusIcon } from "@stll/ui/icons";
import { ListSurface } from "@stll/ui/list-shell";

import { EntryDay } from "@/components/billing/entry-row";
import { ExpenseForm } from "@/components/billing/expense-form";
import type { ExpenseFormValues } from "@/components/billing/expense-form";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { monthOf } from "@/components/billing/month.logic";
import { MonthNavigator } from "@/components/billing/period-navigator";
import {
  ENDED_EDIT_KEYS,
  type EndedEdit,
  useReadAgain,
} from "@/components/billing/use-read-again";
import { CollectionEmpty } from "@/components/collection-empty";
import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { EmptyPeriod } from "@/components/empty-period";
import { EmptyScreen } from "@/components/empty-screen";
import { ExpensesPreview } from "@/components/empty-screen-scenes";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { usePermissions } from "@/hooks/use-permissions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { isRecordChanged } from "@/lib/errors/api";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { isNonEmptyPatch } from "@/lib/mutation-command";
import { useDayReading } from "@/lib/organization/day-reading";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  type SeenExpense,
  useDeleteExpense,
  useUpdateExpense,
} from "@/lib/workspaces/mutations/expenses";
import { entitySummariesOptions } from "@/lib/workspaces/queries/entities";
import { expensesOptions } from "@/lib/workspaces/queries/expenses";

import { ExpensesShell } from "../../-expenses.pending";
import { AddExpenseDialog } from "./add-expense";
import { BillingLead, BillingMonthSkeleton } from "./billing-page.pending";
import { entriesByDay, totalsByCurrency } from "./entry-days.logic";
import { changedExpenseValues } from "./expense-form.logic";
import { ExpenseRow } from "./expense-row";
import { expenseSaveKey } from "./expense-save-key.logic";
import { MatterTimeTabs } from "./matter-time-tabs";

type MatterExpensesProps = {
  grant: BillingReadGrant;
  workspaceId: string;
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
  /** Approved or gone meanwhile: only what was typed is left. */
  ended?: EndedEdit;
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

/** The matter's expenses in one month, day by day. */
export const MatterExpenses = ({ grant, workspaceId }: MatterExpensesProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const timezoneId = Temporal.Now.timeZoneId();
  const day = useDayReading(timezoneId);
  const { today } = day;
  const [date, setDate] = useState(today);
  const [adding, setAdding] = useState({ open: false, date: today });
  const [editing, setEditing] = useState<EditedExpense | null>(null);
  const editingId = editing?.opened.id ?? null;
  const queryClient = useQueryClient();
  const month = monthOf(date);

  // The route loader prefetches the month the page opens on under this key.
  const monthOptions = expensesOptions(grant, {
    workspaceId,
    filters: { dateFrom: month.start, dateTo: month.end },
  });
  const view = queryView(useQuery(monthOptions));
  useQueryViewError(view, "MatterExpenses:month-query");
  // Only an empty month asks whether the matter has any, and when.
  const everyExpense = queryView(
    useQuery({
      ...expensesOptions(grant, { workspaceId }),
      enabled: view.type === "empty",
    }),
  );
  useQueryViewError(everyExpense, "MatterExpenses:every-query");
  // The list names work items by id; only a month with one reads the names.
  const workItems = queryView(
    useQuery({
      ...entitySummariesOptions(workspaceId),
      enabled:
        view.type === "items" &&
        view.items.some(({ matterId }) => matterId !== null),
    }),
  );
  useQueryViewError(workItems, "MatterExpenses:work-items-query");
  const workItemNames = new Map(
    workItems.type === "items"
      ? workItems.items.map(({ id, name }) => [id, name])
      : [],
  );
  const workItemOf = ({ matterId, matterReference }: Expense) => {
    if (matterReference?.type === "unavailable") {
      return t("common.unavailable");
    }
    return matterId === null ? null : (workItemNames.get(matterId) ?? null);
  };
  const canAdd = usePermissions({ expense: ["create"] });
  // The first expense is asked only of someone who may add it.
  const isUnused =
    canAdd && view.type === "empty" && everyExpense.type === "empty";

  const owner = useAsyncOwner(JSON.stringify([workspaceId, editingId]));
  const save = useSharedFlight(expenseSaveKey(workspaceId, editingId ?? "new"));
  const readAgain = useReadAgain();
  const updateExpense = useUpdateExpense();
  const deleteExpense = useDeleteExpense();

  const handleDelete = async (seen: SeenExpense) =>
    await deleteExpense.mutateAsync({ workspaceId, seen });

  /** The draft as stored now, on whatever day or work item. */
  const readDraft = async (id: string) =>
    (
      await queryClient.query({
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
    const again = await readAgain({
      refused: edited.opened.updatedAt,
      read: async () => await readDraft(edited.opened.id),
      // Only drafts were asked for.
      missing: "not-draft",
    });
    if (!owner.isCurrent() || again.type === "unread") {
      return;
    }
    if (again.type === "ended") {
      setEditing({ ...edited, ended: again.reason });
      return;
    }
    const current = again.stored;
    const before = formValuesOf(edited.opened);
    const now = formValuesOf(current);
    setEditing({
      opened: current,
      kept: changedExpenseValues(before, values),
      stored: { ...edited.stored, ...changedExpenseValues(before, now) },
    });
  };

  // Validation can finish after the dialog has been replaced. Only its
  // current visit may start a write or dismiss the editor.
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
      const conflict = Result.isError(result) && isRecordChanged(result.error);
      if (conflict) {
        notifyUserProblem("expected", t("billing.quickEntry.changed"));
      }
      if (!owner.isCurrent()) {
        return;
      }
      if (Result.isOk(result)) {
        setEditing(null);
      } else if (conflict) {
        // The refusal read the month again; the form goes on from there.
        await reopenEdit(editing, values);
      }
    });
  };

  const openAdd = (on: string) => setAdding({ open: true, date: on });
  const totals = (expenses: readonly Expense[]) =>
    format.list(
      totalsByCurrency(expenses).map(({ amount, currency }) =>
        formatCurrencyAmount(amount, currency),
      ),
    );

  const content = () => {
    switch (view.type) {
      case "pending":
        return <BillingMonthSkeleton />;
      case "error":
        return <QueryViewFeedback view={view} />;
      case "empty":
        return <EmptyMonth onShowDate={setDate} view={everyExpense} />;
      case "items": {
        const notBillable = view.items.filter(({ billable }) => !billable);
        return (
          <>
            <SettledQueryViewFeedback view={view} />
            {queryViewError(workItems) !== undefined && (
              <QueryViewFeedback view={workItems} />
            )}
            <BillingLead
              detail={
                notBillable.length > 0
                  ? t("billing.month.notBillable", {
                      amount: totals(notBillable),
                    })
                  : undefined
              }
            >
              {totals(view.items)}
            </BillingLead>
            <ListSurface>
              {entriesByDay(view.items, ({ dateIncurred }) => dateIncurred).map(
                (group) => (
                  <EntryDay
                    add={
                      canAdd
                        ? {
                            label: (on) =>
                              t("billing.month.addExpenseOn", { date: on }),
                            onSelect: () => openAdd(group.date),
                          }
                        : null
                    }
                    date={group.date}
                    key={group.date}
                    total={totalsByCurrency(group.entries).map(
                      ({ amount, currency }) => (
                        <span key={currency}>
                          {formatCurrencyAmount(amount, currency)}
                        </span>
                      ),
                    )}
                  >
                    {group.entries.map((expense) => (
                      <ExpenseRow
                        expense={expense}
                        key={expense.id}
                        onDelete={handleDelete}
                        onEdit={() => setEditing({ opened: expense })}
                        workItem={workItemOf(expense)}
                      />
                    ))}
                  </EntryDay>
                ),
              )}
            </ListSurface>
          </>
        );
      }
      default:
        view satisfies never;
        return panic("Unhandled expenses state");
    }
  };

  return (
    <ExpensesShell
      create={
        canAdd &&
        !isUnused && (
          <Button
            aria-label={t("billing.expenses.addExpense")}
            onClick={() => openAdd(today)}
            size="sm"
          >
            <CollectionCreateContent label={t("billing.expenses.addExpense")} />
          </Button>
        )
      }
      period={
        isUnused ? undefined : (
          <MonthNavigator date={date} day={day} onSelectDate={setDate} />
        )
      }
      viewSwitch={
        <MatterTimeTabs active="expenses" workspaceId={workspaceId} />
      }
    >
      {isUnused ? (
        <CollectionEmpty
          elsewhere={null}
          filters={null}
          layout="page"
          noRecords={
            <EmptyScreen
              description={t("billing.month.expensesDescription")}
              icon={PlusIcon}
              label={t("billing.expenses.addExpense")}
              onClick={() => openAdd(today)}
              preview={<ExpensesPreview />}
            />
          }
          search={null}
        />
      ) : (
        content()
      )}
      <AddExpenseDialog
        date={adding.date}
        onAdded={setDate}
        onOpenChange={(open) => setAdding((current) => ({ ...current, open }))}
        open={adding.open}
        workspaceId={workspaceId}
      />

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setEditing(null);
          }
        }}
        open={editing !== null}
      >
        <DialogPopup
          aria-label={t("billing.expenses.editExpense")}
          className="max-w-md"
        >
          <div className="p-4">
            <DialogTitle className="mb-4" size="sm">
              {t("billing.expenses.editExpense")}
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
                refusal={editing.ended && t(ENDED_EDIT_KEYS[editing.ended])}
                key={`${editing.opened.id}:${editing.opened.updatedAt ?? ""}`}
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
    </ExpensesShell>
  );
};

/** A month without expenses: where the last one of the matter is. */
const EmptyMonth = ({
  onShowDate,
  view,
}: {
  onShowDate: (date: string) => void;
  view: QueryView<Expense[], Error>;
}) => {
  const t = useTranslations("billing");
  const format = useFormatter();
  if (view.type === "pending") {
    return <BillingMonthSkeleton />;
  }
  const latest =
    view.type === "items"
      ? view.items
          .map(({ dateIncurred }) => dateIncurred)
          .toSorted()
          .at(-1)
      : undefined;
  return (
    <>
      <SettledQueryViewFeedback view={view} />
      <div className="pt-3">
        <EmptyPeriod
          action={
            latest !== undefined && (
              <Button
                onClick={() => onShowDate(latest)}
                size="sm"
                variant="outline"
              >
                {t("month.lastExpense", {
                  date: format.dateTime(plainDateEpoch(latest), MEDIUM_DATE),
                })}
              </Button>
            )
          }
        >
          {t("month.noExpenses")}
        </EmptyPeriod>
      </div>
    </>
  );
};
