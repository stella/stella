import { createFileRoute, redirect } from "@tanstack/react-router";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { Temporal, todayFor } from "@stll/time";

import { monthOf } from "@/components/billing/month.logic";
import { isTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  ensureMemberPermission,
  ensurePermissionGrant,
} from "@/lib/auth-queries";
import { prefetchRouteQuery, settlePageParts } from "@/lib/react-query";
import { expensesOptions } from "@/lib/workspaces/queries/expenses";
import { routePresentation } from "@/routes/-route-presentation";

import { ExpensesPage } from "./-expenses.page";
import { ExpensesPending } from "./-expenses.pending";

const reportReadError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey: "workspaces.workspaceId.expenses.loader:failure",
    scope: {
      type: "request",
      method: "GET",
      routeTemplate: "/_protected/workspaces/$workspaceId/expenses",
    },
  });
};

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/expenses",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "billing.timeAndExpenses",
      to: "/workspaces/$workspaceId/expenses",
    }),
  },
  beforeLoad: async ({ context, params }) => {
    if (
      !(await ensureMemberPermission({
        queryClient: context.queryClient,
        permissions: BILLING_MATTER_READ_PERMISSION,
      })) ||
      !(await isTimeBillingRouteEnabled(context.queryClient, {
        userId: context.user.id,
        organizationId: context.user.activeOrganizationId,
      }))
    ) {
      throw redirect({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: params.workspaceId },
      });
    }
  },
  loader: async ({ context, params }) => {
    const grant = await ensurePermissionGrant({
      queryClient: context.queryClient,
      permissions: BILLING_MATTER_READ_PERMISSION,
    });
    if (grant === null) {
      return;
    }
    // The month the page opens on, so both compute an identical
    // `expensesOptions` cache key and the fetch starts during navigation
    // instead of after the component mounts.
    const { start, end } = monthOf(
      todayFor(Temporal.Now.timeZoneId()).toString(),
    );
    const month = expensesOptions(grant, {
      workspaceId: params.workspaceId,
      filters: { dateFrom: start, dateTo: end },
    });
    // A matter without expenses opens on another page than one with some, which
    // only an empty month asks about: both answers arrive before it is drawn.
    await settlePageParts(async () => {
      await prefetchRouteQuery(context.queryClient, month, reportReadError);
      if (context.queryClient.getQueryData(month.queryKey)?.length === 0) {
        await prefetchRouteQuery(
          context.queryClient,
          expensesOptions(grant, { workspaceId: params.workspaceId }),
          reportReadError,
        );
      }
    }, reportReadError);
  },
  component: ExpensesPage,
  pendingComponent: ExpensesPending,
});
