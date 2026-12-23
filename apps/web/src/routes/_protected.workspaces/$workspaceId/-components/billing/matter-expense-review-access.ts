import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import type { PermissionInput } from "@stll/permissions";

import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { usePermissions } from "@/hooks/use-permissions";
import {
  ensureMemberPermission,
  ensurePermissionGrant,
} from "@/lib/auth-queries";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { queryView } from "@/lib/query-view.logic";
import { ensureRouteQueryData } from "@/lib/react-query";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspaceOptions } from "@/lib/workspaces/queries";

const APPROVER = { expense: ["approve"] } satisfies PermissionInput;

/** What the matter lead needs besides leading. */
const REVIEWING_LEAD = { expense: ["update"] } satisfies PermissionInput;

/**
 * The grant to list this matter's expenses, for whoever approves them: with
 * the approve permission, or as its lead. Null for anyone else.
 */
export const useMatterExpensesReviewGrant = (
  workspaceId: string,
): BillingReadGrant | null => {
  const access = usePermissionGrant(BILLING_MATTER_READ_PERMISSION);
  const approves = usePermissions(APPROVER);
  const mayReviewAsLead = usePermissions(REVIEWING_LEAD);
  const userId = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.id,
  });
  const workspace = queryView(
    useQuery({
      ...workspaceOptions(workspaceId),
      enabled: access.type === "granted" && !approves && mayReviewAsLead,
    }),
  );
  useQueryViewError(workspace, "useMatterExpensesReviewGrant:workspace");
  const reviews =
    approves ||
    (mayReviewAsLead &&
      workspace.type === "items" &&
      workspace.items.leadUserId === userId);
  return access.type === "granted" && reviews ? access.grant : null;
};

type MatterExpensesReviewOptions = {
  queryClient: QueryClient;
  userId: string;
  workspaceId: string;
};

/** The same answer for a route loader. */
export const ensureMatterExpensesReviewGrant = async ({
  queryClient,
  userId,
  workspaceId,
}: MatterExpensesReviewOptions): Promise<BillingReadGrant | null> => {
  const grant = await ensurePermissionGrant({
    queryClient,
    permissions: BILLING_MATTER_READ_PERMISSION,
  });
  if (grant === null) {
    return null;
  }
  if (await ensureMemberPermission({ queryClient, permissions: APPROVER })) {
    return grant;
  }
  if (
    !(await ensureMemberPermission({
      queryClient,
      permissions: REVIEWING_LEAD,
    }))
  ) {
    return null;
  }
  const { leadUserId } = await ensureRouteQueryData(
    queryClient,
    workspaceOptions(workspaceId),
  );
  return leadUserId === userId ? grant : null;
};
