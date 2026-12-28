import { useId } from "react";

import { useQueries } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BILLING_STATUS } from "@stll/api-contract";
import { UndoIcon } from "@stll/ui/icons";

import { EntryRow } from "@/components/billing/entry-row";
import { EntryRows } from "@/components/billing/entry-row.pending";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { useListDate } from "@/components/billing/use-list-date";
import { EmptyPeriod } from "@/components/empty-period";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { ApproveChoice } from "@/features/time-review/approve-choice";
import { ChoiceLeft } from "@/features/time-review/choice-left";
import { DecisionButton } from "@/features/time-review/decision-button";
import { ReturnSelected } from "@/features/time-review/return-selected";
import type { TimeReviewRowData } from "@/features/time-review/time-approvals.logic";
import { TimeReviewRow } from "@/features/time-review/time-review-row";
import {
  type TimeReview,
  useItemErrors,
  usePendingRows,
  useTimeReview,
} from "@/features/time-review/use-time-review";
import { useTimekeeperName } from "@/features/time-review/use-timekeeper-name";
import { usePermissions } from "@/hooks/use-permissions";
import { detached } from "@/lib/detached";
import { isVersionConflict } from "@/lib/errors/api";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewErrors } from "@/lib/use-query-view";
import { useUpdateExpense } from "@/lib/workspaces/mutations/expenses";
import type { expensesOptions } from "@/lib/workspaces/queries/expenses";
import type { timeEntriesOptions } from "@/lib/workspaces/queries/time-entries";

import { BillingLead, BillingSection } from "./billing-page.pending";
import {
  approvedMatterExpensesOptions,
  approvedMatterTimeOptions,
  draftMatterExpensesOptions,
  submittedMatterTimeOptions,
} from "./matter-approval-queries";
import {
  ApprovedBand,
  MatterApprovalSkeleton,
} from "./matter-approval-view.pending";
import { useMatterExpensesReviewGrant } from "./matter-expense-review-access";
import { useExpenseCategoryLabel } from "./use-expense-category-label";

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

const ItemError = ({ message }: { message: string | undefined }) =>
  message === undefined ? null : (
    <p className="text-destructive text-sm" role="alert">
      {message}
    </p>
  );

/** How much waits for a decision; approved work below may still be returned. */
const ApprovalLead = ({ waiting }: { waiting: number }) => {
  const t = useTranslations("billing.approval");
  return (
    <BillingLead>
      {waiting === 0 ? t("empty") : t("pending", { count: waiting })}
    </BillingLead>
  );
};

const NothingToReview = () => (
  <EmptyPeriod>{useTranslations("billing.approval")("empty")}</EmptyPeriod>
);

type Read = QueryView<readonly TimeEntryItem[] | readonly ExpenseItem[], Error>;

/**
 * The lists count one figure together, so the page waits for all of them,
 * and says so when one could not be read.
 */
const UnreadLists = ({ reads }: { reads: readonly Read[] }) => {
  const failed = reads.filter((read) => read.type === "error");
  const first = failed.at(0);
  if (first === undefined) {
    return <MatterApprovalSkeleton />;
  }
  const retryFailed = async () =>
    await Promise.all(failed.map(async ({ retry }) => await retry()));
  return <QueryViewFeedback onRetry={retryFailed} view={first} />;
};

const LeadExpenses = ({
  grant,
  workspaceId,
}: Props & { grant: BillingReadGrant }) => {
  const [draft, approved] = useQueries({
    queries: [
      draftMatterExpensesOptions({ grant, workspaceId }),
      approvedMatterExpensesOptions({ grant, workspaceId }),
    ],
  });
  const reads = [queryView(draft), queryView(approved)];
  useQueryViewErrors(reads, "MatterApprovalView.LeadExpenses:query");
  if (draft.data === undefined || approved.data === undefined) {
    return <UnreadLists reads={reads} />;
  }
  const expenses = [...draft.data, ...approved.data];
  if (expenses.length === 0) {
    return <NothingToReview />;
  }
  return (
    <>
      <ApprovalLead waiting={draft.data.length} />
      <ExpenseApprovals expenses={expenses} workspaceId={workspaceId} />
    </>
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
  // Above the sections, which come and go with their entries: what was chosen
  // stays known when the last of them leaves and new ones arrive.
  const nameTimekeeper = useTimekeeperName();
  const reviews = useTimeReview();
  const [submittedRead, approvedRead] = useQueries({
    queries: [
      submittedMatterTimeOptions(workspaceId, userId),
      approvedMatterTimeOptions(workspaceId, userId),
    ],
  });
  // The route loader starts these beside the time above.
  const expenseReads = useQueries({
    queries: (expensesGrant === null ? [] : [expensesGrant]).flatMap(
      (grant) => [
        draftMatterExpensesOptions({ grant, workspaceId }),
        approvedMatterExpensesOptions({ grant, workspaceId }),
      ],
    ),
  });
  const timeViews = [queryView(submittedRead), queryView(approvedRead)];
  const expenseViews = expenseReads.map((read) => queryView(read));
  useQueryViewErrors(timeViews, "MatterApprovalView.ApprovalLists:time");
  useQueryViewErrors(expenseViews, "MatterApprovalView.ApprovalLists:expenses");
  const submittedEntries = submittedRead.data;
  const approvedEntries = approvedRead.data;
  if (
    submittedEntries === undefined ||
    approvedEntries === undefined ||
    expenseReads.some(({ data }) => data === undefined)
  ) {
    return <UnreadLists reads={[...timeViews, ...expenseViews]} />;
  }
  const expenses = expenseReads.flatMap(({ data = [] }) => data);

  const waitingExpenses = expenses.filter(
    ({ status }) => status === BILLING_STATUS.DRAFT,
  );
  const submitted = submittedEntries.map(
    reviewRowOf(workspaceId, nameTimekeeper),
  );
  const review = reviews.of(workspaceId, submitted);
  const showsTime =
    submitted.length + approvedEntries.length > 0 ||
    review.choice.type === "entries";
  if (!showsTime && expenses.length === 0) {
    return <NothingToReview />;
  }
  // The sections keep their order and their identity while work is decided: a
  // half-written return comment or a checked entry must survive the last
  // approval above it.
  return (
    <>
      <ApprovalLead waiting={submitted.length + waitingExpenses.length} />
      {showsTime && (
        <TimeApprovals
          approved={approvedEntries.map(
            reviewRowOf(workspaceId, nameTimekeeper),
          )}
          key="time"
          review={review}
          submitted={submitted}
        />
      )}
      {expenses.length > 0 && (
        <ExpenseApprovals
          expenses={expenses}
          key="expenses"
          workspaceId={workspaceId}
        />
      )}
    </>
  );
};

type TimeEntryItem = Awaited<
  ReturnType<NonNullable<ReturnType<typeof timeEntriesOptions>["queryFn"]>>
>[number];

const reviewRowOf =
  (workspaceId: string, nameTimekeeper: ReturnType<typeof useTimekeeperName>) =>
  (entry: TimeEntryItem): TimeReviewRowData => ({
    id: entry.id,
    updatedAt: entry.updatedAt,
    workspaceId,
    timekeeperName: nameTimekeeper({
      userId: entry.userId,
      name: entry.userName,
    }),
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
  review,
  submitted,
  approved,
}: {
  review: TimeReview;
  submitted: readonly TimeReviewRowData[];
  approved: readonly TimeReviewRowData[];
}) => {
  const t = useTranslations();
  // A checked entry that another approver handled meanwhile is no longer here.
  const selected = submitted.filter(review.isChecked);
  const titleId = useId();
  const show = { timekeeper: true, matter: false, date: true };

  return (
    <BillingSection
      actions={
        (review.choice.type === "entries" || submitted.length > 1) && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ReturnSelected review={review} selected={selected} />
            <ApproveChoice review={review} rows={submitted} />
          </div>
        )
      }
      title={t("billing.approval.timeEntries")}
      titleId={titleId}
    >
      <ChoiceLeft review={review} rows={submitted} />
      {submitted.length > 0 && (
        <EntryRows>
          {submitted.map((row) => (
            <TimeReviewRow
              frame="plain"
              key={row.id}
              review={review}
              row={row}
              show={show}
              stage="submitted"
            />
          ))}
        </EntryRows>
      )}
      {approved.length > 0 && (
        <ApprovedBand>{t("billing.statuses.approved")}</ApprovedBand>
      )}
      {approved.length > 0 && (
        <EntryRows>
          {approved.map((row) => (
            <TimeReviewRow
              frame="plain"
              key={row.id}
              review={review}
              row={row}
              show={show}
              stage="approved"
            />
          ))}
        </EntryRows>
      )}
    </BillingSection>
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
  const listDate = useListDate();
  const titleId = useId();
  const categoryLabel = useExpenseCategoryLabel();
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

  const row = (expense: ExpenseItem) => {
    const description = expense.description.trim();
    const category = categoryLabel(expense.category);
    const title = description === "" ? category : description;
    const isDraft = expense.status === BILLING_STATUS.DRAFT;
    const details = [
      expense.userName,
      listDate(expense.dateIncurred),
      description === "" ? null : category,
      expense.billable ? null : t("billing.nonBillable"),
    ].filter((detail) => detail !== null);
    return (
      <EntryRow
        actions={
          isDraft
            ? []
            : [
                {
                  label: t("billing.revertToDraft"),
                  icon: <UndoIcon />,
                  onClick: () => setStatus(expense, "draft"),
                },
              ]
        }
        busyReason={pending.has(expense.id) ? t("common.saving") : undefined}
        decision={
          isDraft ? (
            <DecisionButton
              loading={pending.has(expense.id)}
              onDecide={() => setStatus(expense, "approved")}
              variant="outline"
            >
              {t("billing.approve")}
            </DecisionButton>
          ) : undefined
        }
        details={details}
        figure={formatCurrencyAmount(expense.amount, expense.currency)}
        frame="plain"
        key={expense.id}
        lines={3}
        note={<ItemError message={itemErrors.errors[expense.id]} />}
        title={title}
      />
    );
  };
  const waiting = expenses.filter(
    ({ status }) => status === BILLING_STATUS.DRAFT,
  );
  const approved = expenses.filter(
    ({ status }) => status !== BILLING_STATUS.DRAFT,
  );

  return (
    <BillingSection title={t("common.expenses")} titleId={titleId}>
      {waiting.length > 0 && <EntryRows>{waiting.map(row)}</EntryRows>}
      {approved.length > 0 && (
        <ApprovedBand>{t("billing.statuses.approved")}</ApprovedBand>
      )}
      {approved.length > 0 && <EntryRows>{approved.map(row)}</EntryRows>}
    </BillingSection>
  );
};
