import { getRouteApi, Navigate } from "@tanstack/react-router";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { PermissionGate } from "@/routes/_protected.workspaces/$workspaceId/-components/permission-gate";

import { MatterExpenses } from "./-components/billing/matter-expenses";
import { ExpensesPending } from "./-expenses.pending";

const routeApi = getRouteApi("/_protected/workspaces/$workspaceId/expenses");

export function ExpensesPage() {
  const workspaceId = routeApi.useParams({
    select: (p) => p.workspaceId,
  });
  return (
    <PermissionGate
      denied={
        <Navigate
          params={{ workspaceId }}
          replace
          to="/workspaces/$workspaceId"
        />
      }
      pending={<ExpensesPending />}
      permissions={BILLING_MATTER_READ_PERMISSION}
    >
      {(grant) => <MatterExpenses grant={grant} workspaceId={workspaceId} />}
    </PermissionGate>
  );
}
