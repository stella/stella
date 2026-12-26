import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { memberHasPermissions } from "@stll/permissions";
import { Temporal, todayFor } from "@stll/time";

import { monthOf } from "@/components/billing/month.logic";
import { isTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { routeLoadMode } from "@/lib/query-view.logic";
import { ensureRouteQueryData, prefetchRouteQuery } from "@/lib/react-query";
import {
  timeEntriesOptions,
  timeEntrySuggestionsOptions,
} from "@/lib/workspaces/queries/time-entries";
import { routeSearchSchema } from "@/route-search-params";
import { routePresentation } from "@/routes/-route-presentation";

import {
  approvedMatterExpensesOptions,
  approvedMatterTimeOptions,
  draftMatterExpensesOptions,
  submittedMatterTimeOptions,
} from "./-components/billing/matter-approval-queries";
import { ensureMatterExpensesReviewGrant } from "./-components/billing/matter-expense-review-access";
import { personalMonthFilters } from "./-components/billing/personal-timesheet.logic";
import { TimesheetsPage } from "./-timesheets.page";
import { MatterTimesheetsPending } from "./-timesheets.pending";

/**
 * `view=approvals` opens the matter's approval queue, so the invoice composer
 * can link straight to the work that is waiting.
 */
const timesheetsSearchSchema = routeSearchSchema({
  view: v.optional(v.picklist(["approvals"])),
  rates: v.optional(v.literal("manage")),
  codes: v.optional(v.literal("manage")),
});

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/timesheets",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "billing.timeAndExpenses",
      to: "/workspaces/$workspaceId/timesheets",
    }),
  },
  validateSearch: timesheetsSearchSchema,
  loaderDeps: ({ search }) => ({ view: search.view }),
  beforeLoad: async ({ context, params }) => {
    if (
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

    const role = await ensureRouteQueryData(context.queryClient, roleOptions);
    const canReadTimeEntries = memberHasPermissions({
      role,
      billingAccess: false,
      permissions: { timeEntry: ["read"] },
    });
    if (!canReadTimeEntries) {
      throw redirect({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: params.workspaceId },
      });
    }

    return {
      canApproveMatterTime: memberHasPermissions({
        role,
        billingAccess: false,
        permissions: { timeEntry: ["approve"] },
      }),
    };
  },
  loader: async ({ cause, context, deps, params }) => {
    const { queryClient, user } = context;
    const { workspaceId } = params;
    const opensApprovals =
      deps.view === "approvals" && context.canApproveMatterTime;
    const expensesGrant =
      deps.view === "approvals"
        ? await ensureMatterExpensesReviewGrant({
            queryClient,
            userId: user.id,
            workspaceId,
          })
        : null;
    const opensLeadExpenses = !opensApprovals && expensesGrant !== null;
    // The month the page opens on, under the key the page reads.
    const today = todayFor(Temporal.Now.timeZoneId()).toString();
    const entries = timeEntriesOptions(
      workspaceId,
      user.id,
      personalMonthFilters(monthOf(today)),
    );
    const submitted = submittedMatterTimeOptions(workspaceId, user.id);
    const approved = approvedMatterTimeOptions(workspaceId, user.id);
    const suggestions = timeEntrySuggestionsOptions(
      workspaceId,
      user.id,
      today,
      Temporal.Now.timeZoneId(),
    );
    const expenseQueries =
      expensesGrant === null
        ? []
        : [
            draftMatterExpensesOptions({ grant: expensesGrant, workspaceId }),
            approvedMatterExpensesOptions({
              grant: expensesGrant,
              workspaceId,
            }),
          ];
    const personalOrExpenseQueries = opensLeadExpenses
      ? expenseQueries
      : [entries, suggestions];
    const queries = opensApprovals
      ? [submitted, approved, ...expenseQueries]
      : personalOrExpenseQueries;
    let hasCachedPages = true;
    for (const options of queries) {
      if (queryClient.getQueryData(options.queryKey) === undefined) {
        hasCachedPages = false;
        break;
      }
    }
    const mode = routeLoadMode({ cause, hasCachedPages });
    if (hasCachedPages && mode === "background") {
      return;
    }
    // The page itself says what could not be read.
    const onError = (error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "workspaces.workspaceId.timesheets.loader:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/_protected/workspaces/$workspaceId/timesheets",
        },
      });
    };
    const loadExpenses = async (grant: BillingReadGrant) =>
      await Promise.all([
        prefetchRouteQuery(
          queryClient,
          draftMatterExpensesOptions({ grant, workspaceId }),
          onError,
        ),
        prefetchRouteQuery(
          queryClient,
          approvedMatterExpensesOptions({ grant, workspaceId }),
          onError,
        ),
      ]);
    const load = async () => {
      if (opensApprovals) {
        await Promise.all([
          prefetchRouteQuery(queryClient, submitted, onError),
          prefetchRouteQuery(queryClient, approved, onError),
          expensesGrant === null ? undefined : loadExpenses(expensesGrant),
        ]);
        return;
      }
      if (opensLeadExpenses) {
        await loadExpenses(expensesGrant);
        return;
      }
      await Promise.all([
        prefetchRouteQuery(queryClient, entries, onError),
        prefetchRouteQuery(queryClient, suggestions, onError),
      ]);
    };
    const loading = load();
    if (mode === "await") {
      await loading;
    } else {
      detached(loading, "timesheets.view-prefetch");
    }
  },
  remountDeps: ({ params }) => params.workspaceId,
  pendingComponent: MatterTimesheetsPending,
  component: TimesheetsPage,
});
