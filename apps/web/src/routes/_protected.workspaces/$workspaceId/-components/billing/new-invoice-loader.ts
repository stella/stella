import { useQueries, useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";

import type { PermissionInput } from "@stll/permissions";

import { usePermissions } from "@/hooks/use-permissions";
import { getAnalytics } from "@/lib/analytics/provider";
import { ensureMemberPermission } from "@/lib/auth-queries";
import { queryView } from "@/lib/query-view.logic";
import { prefetchRouteQuery } from "@/lib/react-query";
import { useQueryViewError } from "@/lib/use-query-view";

import {
  draftMatterExpensesOptions,
  submittedMatterTimeOptions,
} from "./matter-approval-queries";
import {
  ensureMatterExpensesReviewGrant,
  useMatterExpensesReviewGrant,
} from "./matter-expense-review-access";

/** Whoever approves time; a matter lead approves only the expenses here. */
const TIME_APPROVER = { timeEntry: ["approve"] } satisfies PermissionInput;

/**
 * How much of the matter's work waits for this reader's approval: submitted
 * time for a time approver, draft expenses for whoever reviews them. A hint:
 * a failed read reports itself and counts nothing.
 */
export const usePendingApprovalCount = (workspaceId: string): number => {
  const userId = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.id,
  });
  const approvesTime = usePermissions(TIME_APPROVER);
  const expensesGrant = useMatterExpensesReviewGrant(workspaceId);
  const time = queryView(
    useQuery({
      ...submittedMatterTimeOptions(workspaceId, userId),
      enabled: approvesTime,
    }),
  );
  useQueryViewError(time, "usePendingApprovalCount:time");
  const expensesQuery = useQueries({
    queries: (expensesGrant === null ? [] : [expensesGrant]).map((grant) =>
      draftMatterExpensesOptions({ grant, workspaceId }),
    ),
  }).at(0);
  const expenses =
    expensesQuery === undefined
      ? ({ type: "pending" } as const)
      : queryView(expensesQuery);
  useQueryViewError(expenses, "usePendingApprovalCount:expenses");
  // A disabled query still answers from the cache, so its count is gated too.
  return (
    (approvesTime && time.type === "items" ? time.items.length : 0) +
    (expenses.type === "items" ? expenses.items.length : 0)
  );
};

type PendingApprovalsLoad = {
  queryClient: QueryClient;
  userId: string;
  workspaceId: string;
};

/**
 * Warms the lists `usePendingApprovalCount` reads, for the same readers. A
 * failed list is reported and never rejects, so the composer still opens.
 */
export const prefetchPendingApprovals = async ({
  queryClient,
  userId,
  workspaceId,
}: PendingApprovalsLoad) => {
  const captureError = (error: unknown) => {
    getAnalytics().captureError(error, {
      fingerprintKey: "prefetchPendingApprovals:failure",
      scope: { type: "handler", handlerId: "prefetchPendingApprovals:failure" },
    });
  };
  const prefetchTime = async () => {
    if (
      await ensureMemberPermission({ queryClient, permissions: TIME_APPROVER })
    ) {
      await prefetchRouteQuery(
        queryClient,
        submittedMatterTimeOptions(workspaceId, userId),
        captureError,
      );
    }
  };
  const prefetchExpenses = async () => {
    const grant = await ensureMatterExpensesReviewGrant({
      queryClient,
      userId,
      workspaceId,
    });
    if (grant !== null) {
      await prefetchRouteQuery(
        queryClient,
        draftMatterExpensesOptions({ grant, workspaceId }),
        captureError,
      );
    }
  };
  await Promise.all([prefetchTime(), prefetchExpenses()]);
};
