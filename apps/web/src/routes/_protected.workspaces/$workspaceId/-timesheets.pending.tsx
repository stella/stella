import type { ComponentProps } from "react";

import { useSearch } from "@tanstack/react-router";

import { MonthNavigatorFace } from "@/components/billing/month-navigator.pending";
import { usePendingCache } from "@/components/pending-cache";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

import {
  BillingCreateFace,
  BillingMonthSkeleton,
  BillingPageShell,
} from "./-components/billing/billing-page.pending";
import { MatterApprovalSkeleton } from "./-components/billing/matter-approval-view.pending";
import { MatterTimeTabsFace } from "./-components/billing/matter-time-tabs.pending";

export const MatterTimesheetsShell = (
  props: Pick<
    ComponentProps<typeof BillingPageShell>,
    "children" | "create" | "period" | "viewSwitch"
  >,
) => <BillingPageShell {...props} title="billing.timeAndExpenses" />;

export const MatterTimesheetsPending = framePendingView(() => {
  const view = useSearch({
    strict: false,
    select: (search) => search.view,
  });
  const queryClient = usePendingCache();
  const canLogTime =
    queryClient !== null &&
    cachedRoleGrants(queryClient, { timeEntry: ["create"] });
  const approvals = view === "approvals";
  return (
    <MatterTimesheetsShell
      create={
        !approvals && canLogTime && <BillingCreateFace label="common.logTime" />
      }
      period={approvals ? undefined : <MonthNavigatorFace />}
      viewSwitch={
        <MatterTimeTabsFace active={approvals ? "approvals" : "personal"} />
      }
    >
      {approvals ? <MatterApprovalSkeleton /> : <BillingMonthSkeleton />}
    </MatterTimesheetsShell>
  );
});
