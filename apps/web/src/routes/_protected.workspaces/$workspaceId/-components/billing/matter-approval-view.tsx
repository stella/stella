import { useSuspenseQueries } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { ReturnSelected } from "@/features/time-review/return-selected";
import {
  TimeReviewRow,
  type TimeReviewRowData,
} from "@/features/time-review/time-review-row";
import {
  useItemErrors,
  usePendingRows,
  useTimeReview,
} from "@/features/time-review/use-time-review";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { isVersionConflict } from "@/lib/errors/api";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { MEDIUM_DATE_FORMAT } from "@/lib/relative-time";
import { useUpdateExpense } from "@/lib/workspaces/mutations/expenses";
import type { expensesOptions } from "@/lib/workspaces/queries/expenses";
import type { timeEntriesOptions } from "@/lib/workspaces/queries/time-entries";

import {
  approvedMatterExpensesOptions,
  approvedMatterTimeOptions,
  draftMatterExpensesOptions,
  submittedMatterTimeOptions,
} from "./matter-approval-queries";
import {
  MatterTimeApprovalLayout,
  MatterTimeApprovalRows,
} from "./matter-approval-view.pending";
import { useMatterExpensesReviewGrant } from "./matter-expense-review-access";

type Props = { workspaceId: string };

/**
 * The matter's submitted time and draft expenses from every timekeeper, for
 * someone who may approve them; invoices bill only approved work. A matter
 * lead without the approve grant gets the expenses alone, as the API lists
 * them only their own time here. Nothing renders for anyone else.
 */
export const MatterApprovalView = ({ workspaceId }: Props) => {
  const canApproveTime = usePermissions({ timeEntry: ["approve"] });
  const expensesGrant = useMatterExpensesReviewGrant(workspaceId);
  if (canApproveTime) {
    return (
      <ApprovalLists expensesGrant={expensesGrant} workspaceId={workspaceId} />
    );
  }
  return expensesGrant === null ? null : (
    <LeadExpenses grant={expensesGrant} workspaceId={workspaceId} />
  );
};

const useWorkDate = () => {
  const format = useFormatter();
  return (date: string) =>
    format.dateTime(
      Temporal.PlainDate.from(date).toZonedDateTime({ timeZone: "UTC" })
        .epochMilliseconds,
      { ...MEDIUM_DATE_FORMAT, timeZone: "UTC" },
    );
};

const ItemError = ({ message }: { message: string | undefined }) =>
  message === undefined ? null : (
    <p className="text-destructive mt-1 text-sm" role="alert">
      {message}
    </p>
  );

const NothingToApprove = () => {
  const t = useTranslations();
  return (
    <p className="text-muted-foreground text-sm">
      {t("billing.approval.empty")}
    </p>
  );
};

const LeadExpenses = ({
  grant,
  workspaceId,
}: Props & { grant: BillingReadGrant }) => {
  const [{ data: draft }, { data: approved }] = useSuspenseQueries({
    queries: [
      draftMatterExpensesOptions({ grant, workspaceId }),
      approvedMatterExpensesOptions({ grant, workspaceId }),
    ],
  });
  const expenses = [...draft, ...approved];
  return expenses.length === 0 ? (
    <NothingToApprove />
  ) : (
    <ExpenseApprovals expenses={expenses} workspaceId={workspaceId} />
  );
};

const ApprovalLists = ({
  expensesGrant,
  workspaceId,
}: Props & {
  /** Null for a time approver who may not list the expenses. */
  expensesGrant: BillingReadGrant | null;
}) => {
  const userId = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.id,
  });
  const [{ data: submittedEntries }, { data: approvedEntries }] =
    useSuspenseQueries({
      queries: [
        submittedMatterTimeOptions(workspaceId, userId),
        approvedMatterTimeOptions(workspaceId, userId),
      ],
    });
  // The route loader starts these beside the time above.
  const expenses = useSuspenseQueries({
    queries: (expensesGrant === null ? [] : [expensesGrant]).flatMap(
      (grant) => [
        draftMatterExpensesOptions({ grant, workspaceId }),
        approvedMatterExpensesOptions({ grant, workspaceId }),
      ],
    ),
  }).flatMap(({ data }) => data);

  if (
    submittedEntries.length === 0 &&
    approvedEntries.length === 0 &&
    expenses.length === 0
  ) {
    return <NothingToApprove />;
  }
  return (
    <div className="flex flex-col gap-6">
      <TimeApprovals
        approvedEntries={approvedEntries}
        submittedEntries={submittedEntries}
        workspaceId={workspaceId}
      />
      {expenses.length > 0 && (
        <ExpenseApprovals expenses={expenses} workspaceId={workspaceId} />
      )}
    </div>
  );
};

type TimeEntryItem = Awaited<
  ReturnType<NonNullable<ReturnType<typeof timeEntriesOptions>["queryFn"]>>
>[number];

const reviewRowOf =
  (workspaceId: string) =>
  (entry: TimeEntryItem): TimeReviewRowData => ({
    id: entry.id,
    updatedAt: entry.updatedAt,
    workspaceId,
    timekeeperName: entry.userName,
    matterName: null,
    dateWorked: entry.dateWorked,
    durationMinutes: entry.durationMinutes,
    billedMinutes: entry.billedMinutes,
    rateAtEntry: entry.rateAtEntry,
    currency: entry.currency,
    billable: entry.billable,
    noCharge: entry.noCharge,
    narrative: entry.narrative,
    returnComment: entry.returnComment,
  });

const TimeApprovals = ({
  workspaceId,
  submittedEntries,
  approvedEntries,
}: Props & {
  submittedEntries: readonly TimeEntryItem[];
  approvedEntries: readonly TimeEntryItem[];
}) => {
  const t = useTranslations();
  const submitted = submittedEntries.map(reviewRowOf(workspaceId));
  const review = useTimeReview().of(workspaceId, submitted);
  const approved = approvedEntries.map(reviewRowOf(workspaceId));
  // A checked entry that another approver handled meanwhile is no longer here.
  const selected = submitted.filter(review.isChecked);
  const show = { timekeeper: true, matter: false, date: true };

  return (
    <MatterTimeApprovalLayout
      actions={
        selected.length > 0 && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ReturnSelected review={review} selected={selected} />
            <Button
              loading={selected.some(({ id }) => review.isPending(id))}
              onClick={() => review.approve(selected)}
              size="sm"
            >
              {t("billing.approval.approveSelected", {
                count: selected.length,
              })}
            </Button>
          </div>
        )
      }
      title={t("billing.approval.timeEntries")}
    >
      <MatterTimeApprovalRows>
        {submitted.map((row) => (
          <TimeReviewRow
            key={row.id}
            review={review}
            row={row}
            show={show}
            stage="submitted"
          />
        ))}
      </MatterTimeApprovalRows>
      {approved.length > 0 && (
        <Heading level={3} tone="muted" variant="note">
          {t("billing.statuses.approved")}
        </Heading>
      )}
      <MatterTimeApprovalRows>
        {approved.map((row) => (
          <TimeReviewRow
            key={row.id}
            review={review}
            row={row}
            show={show}
            stage="approved"
          />
        ))}
      </MatterTimeApprovalRows>
    </MatterTimeApprovalLayout>
  );
};

type ExpenseItem = Awaited<
  ReturnType<NonNullable<ReturnType<typeof expensesOptions>["queryFn"]>>
>[number];

const ExpenseApprovals = ({
  workspaceId,
  expenses,
}: Props & { expenses: readonly ExpenseItem[] }) => {
  const t = useTranslations();
  const workDate = useWorkDate();
  const itemErrors = useItemErrors();
  const updateExpense = useUpdateExpense();
  const pending = usePendingRows();

  const requestStatus = async (
    { id, updatedAt }: ExpenseItem,
    status: "draft" | "approved",
  ) => {
    const outcome = await updateExpense
      .mutateAsync({ workspaceId, seen: { id, updatedAt }, status })
      .then(() => ({ type: "updated" as const }))
      .catch((error: unknown) => ({ type: "failed" as const, error }));
    if (outcome.type === "failed") {
      itemErrors.show([id], {
        [id]:
          status === "draft" && isVersionConflict(outcome.error)
            ? itemErrors.returnRefusalText("version_conflict")
            : itemErrors.errorText(outcome.error),
      });
      return;
    }
    itemErrors.show([id], {});
  };
  const setStatus = (expense: ExpenseItem, status: "draft" | "approved") =>
    detached(
      pending.track([expense.id], requestStatus(expense, status)),
      "matter-approval.update-expense",
    );

  return (
    <section className="flex flex-col gap-3">
      <Heading level={2} variant="label">
        {t("common.expenses")}
      </Heading>
      {expenses.map((expense) => (
        <div
          className="flex items-center gap-3 rounded-md border p-3"
          key={expense.id}
        >
          <div className="min-w-0 flex-1">
            <p className="text-sm" dir="auto">
              {expense.userName}: {expense.description}
            </p>
            <p className="text-muted-foreground text-sm tabular-nums">
              {workDate(expense.dateIncurred)} ·{" "}
              {formatCurrencyAmount(expense.amount, expense.currency)}
            </p>
            <ItemError message={itemErrors.errors[expense.id]} />
          </div>
          {expense.status === "draft" ? (
            <Button
              loading={pending.has(expense.id)}
              onClick={() => setStatus(expense, "approved")}
              size="sm"
            >
              {t("billing.approve")}
            </Button>
          ) : (
            <Button
              loading={pending.has(expense.id)}
              onClick={() => setStatus(expense, "draft")}
              size="sm"
              variant="outline"
            >
              {t("billing.revertToDraft")}
            </Button>
          )}
        </div>
      ))}
    </section>
  );
};
