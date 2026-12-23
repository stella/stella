import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";

import type { PermissionInput } from "@stll/permissions";

import { usePermissions } from "@/hooks/use-permissions";
import { ensureMemberPermission } from "@/lib/auth-queries";
import { queryView } from "@/lib/query-view.logic";
import { ensureRouteQueryData } from "@/lib/react-query";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspaceOptions } from "@/lib/workspaces/queries";

const APPROVER = { expense: ["approve"] } satisfies PermissionInput;

/** What the matter lead needs besides leading: the list itself needs billing. */
const REVIEWING_LEAD = {
  billing: ["read"],
  expense: ["update"],
} satisfies PermissionInput;

/**
 * Whether the reader approves this matter's expenses: with the approve grant,
 * or as its lead when they can already list them.
 */
export const useReviewsMatterExpenses = (workspaceId: string): boolean => {
  const approves = usePermissions(APPROVER);
  const mayReviewAsLead = usePermissions(REVIEWING_LEAD);
  const userId = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.id,
  });
  const workspace = queryView(
    useQuery({
      ...workspaceOptions(workspaceId),
      enabled: !approves && mayReviewAsLead,
    }),
  );
  useQueryViewError(workspace, "useReviewsMatterExpenses:workspace");
  return (
    approves ||
    (mayReviewAsLead &&
      workspace.type === "items" &&
      workspace.items.leadUserId === userId)
  );
};

type ReviewsMatterExpensesOptions = {
  queryClient: QueryClient;
  userId: string;
  workspaceId: string;
};

/** The same answer for a route loader. */
export const ensureReviewsMatterExpenses = async ({
  queryClient,
  userId,
  workspaceId,
}: ReviewsMatterExpensesOptions): Promise<boolean> => {
  if (await ensureMemberPermission({ queryClient, permissions: APPROVER })) {
    return true;
  }
  if (
    !(await ensureMemberPermission({
      queryClient,
      permissions: REVIEWING_LEAD,
    }))
  ) {
    return false;
  }
  const { leadUserId } = await ensureRouteQueryData(
    queryClient,
    workspaceOptions(workspaceId),
  );
  return leadUserId === userId;
};
