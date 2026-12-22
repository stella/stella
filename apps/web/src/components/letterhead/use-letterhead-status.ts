import { useQuery } from "@tanstack/react-query";

import { isInternalMemberRole } from "@stll/permissions";

import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { letterheadOptions } from "@/queries/organization-settings";

export const useLetterheadStatus = () => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const role = useQuery(roleOptions);
  const roleView = queryView(role);
  useQueryViewError(roleView, "useLetterheadStatus:role");
  const roleFailed = queryViewError(roleView) !== undefined;
  const canRead =
    !roleFailed &&
    roleView.type === "items" &&
    isInternalMemberRole(roleView.items);
  const options = letterheadOptions({ organizationId, userId });
  const query = useQuery({ ...options, enabled: canRead });
  const view = queryView(query);
  useQueryViewError(view, "useLetterheadStatus:query");
  const failed = roleFailed || (canRead && queryViewError(view) !== undefined);
  const pending =
    roleView.type === "pending" || (canRead && view.type === "pending");
  return {
    organizationId,
    userId,
    queryKey: options.queryKey,
    canRead,
    pending,
    failed,
    fetching: query.isFetching,
    retry: async () => {
      if (roleFailed) {
        await role.refetch();
      } else {
        await query.refetch();
      }
    },
    status: canRead && view.type === "items" ? view.items : null,
  };
};
