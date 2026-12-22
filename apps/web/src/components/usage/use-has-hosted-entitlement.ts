import { useQuery } from "@tanstack/react-query";

import { env } from "@/env";
import { queryView } from "@/lib/query-view.logic";
import { usageEntitlementOptions } from "@/lib/usage-queries";
import { useQueryViewError } from "@/lib/use-query-view";

/** Whether the member can open the organization's hosted usage management. */
export const useHasHostedEntitlement = ({
  canManageOrganization,
  organizationId,
}: {
  canManageOrganization: boolean;
  organizationId: string;
}): boolean => {
  const query = useQuery({
    ...usageEntitlementOptions({ organizationId }),
    enabled: env.VITE_FEATURE_USAGE && canManageOrganization,
  });
  const view = queryView(query);
  useQueryViewError(view, "useHasHostedEntitlement:query");
  return (
    canManageOrganization &&
    view.type === "items" &&
    view.items.entitlement?.source === "hosted"
  );
};
