import type { ComponentProps } from "react";

import { MonthNavigatorFace } from "@/components/billing/month-navigator.pending";
import { usePendingCache } from "@/components/pending-cache";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

import {
  BillingCreateFace,
  BillingMonthSkeleton,
  BillingPageShell,
} from "./-components/billing/billing-page.pending";
import { MatterTimeTabsFace } from "./-components/billing/matter-time-tabs.pending";

export const ExpensesShell = (
  props: Pick<
    ComponentProps<typeof BillingPageShell>,
    "children" | "create" | "period" | "viewSwitch"
  >,
) => <BillingPageShell {...props} title="common.expenses" />;

export const ExpensesPending = framePendingView(() => {
  const queryClient = usePendingCache();
  const canAdd =
    queryClient !== null &&
    cachedRoleGrants(queryClient, { expense: ["create"] });
  return (
    <ExpensesShell
      create={
        canAdd && <BillingCreateFace label="billing.expenses.addExpense" />
      }
      period={<MonthNavigatorFace />}
      viewSwitch={<MatterTimeTabsFace active="expenses" />}
    >
      <BillingMonthSkeleton />
    </ExpensesShell>
  );
});
