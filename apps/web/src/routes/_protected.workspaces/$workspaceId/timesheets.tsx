import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { memberHasPermissions } from "@stll/permissions";
import { Temporal } from "@stll/time";

import { isTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { routeLoadMode } from "@/lib/query-view.logic";
import {
  ensureRouteInfiniteQueryData,
  ensureRouteQueryData,
} from "@/lib/react-query";
import {
  timeEntriesInfiniteOptions,
  timeEntrySuggestionsOptions,
  timeEntrySummaryOptions,
} from "@/lib/workspaces/queries/time-entries";
import { routeSearchSchema } from "@/route-search-params";

import {
  approvedMatterExpensesOptions,
  approvedMatterTimeOptions,
  draftMatterExpensesOptions,
  submittedMatterTimeOptions,
} from "./-components/billing/matter-approval-queries";
import { ensureMatterExpensesReviewGrant } from "./-components/billing/matter-expense-review-access";
import { TimesheetsPage } from "./-timesheets.page";
import { MatterTimesheetsPending } from "./-timesheets.pending";

/**
 * `view=approvals` opens the matter's approval queue, so the invoice composer
 * can link straight to the work that is waiting.
 */
const timesheetsSearchSchema = routeSearchSchema({
  view: v.optional(v.picklist(["approvals"])),
  rates: v.optional(v.literal("manage")),
});

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/timesheets",
)({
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
    const today = Temporal.Now.instant()
      .toZonedDateTimeISO(Temporal.Now.timeZoneId())
      .toPlainDate()
      .toString();
    const entries = timeEntriesInfiniteOptions(workspaceId, user.id, {
      dateFrom: today,
      dateTo: today,
      scope: "me",
    });
    const submitted = submittedMatterTimeOptions(workspaceId, user.id);
    const approved = approvedMatterTimeOptions(workspaceId, user.id);
    const summary = timeEntrySummaryOptions(workspaceId, user.id, today, today);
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
      : [entries, summary, suggestions];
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
    const loadExpenses = async (grant: BillingReadGrant) =>
      await Promise.all([
        ensureRouteQueryData(
          queryClient,
          draftMatterExpensesOptions({ grant, workspaceId }),
        ),
        ensureRouteQueryData(
          queryClient,
          approvedMatterExpensesOptions({ grant, workspaceId }),
        ),
      ]);
    const load = async () => {
      if (opensApprovals) {
        await Promise.all([
          ensureRouteQueryData(queryClient, submitted),
          ensureRouteQueryData(queryClient, approved),
          expensesGrant === null ? undefined : loadExpenses(expensesGrant),
        ]);
        return;
      }
      if (opensLeadExpenses) {
        await loadExpenses(expensesGrant);
        return;
      }
      await Promise.all([
        ensureRouteInfiniteQueryData(queryClient, entries),
        ensureRouteQueryData(queryClient, summary),
        ensureRouteQueryData(queryClient, suggestions),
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
