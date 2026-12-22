import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { ManageHostedUsageButton } from "@/components/usage/manage-hosted-usage-button";
import {
  USAGE_LIMIT_DESCRIPTION_KEYS,
  USAGE_LIMIT_TITLE_KEYS,
} from "@/components/usage/usage-limit-text";
import type { UsageLimitExceededReason } from "@/components/usage/usage-limit-text";
import { useHasHostedEntitlement } from "@/components/usage/use-has-hosted-entitlement";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/** What the usage-limit modal says, in place, where a result would stand. */
export const UsageLimitNotice = ({
  reason,
}: {
  reason: UsageLimitExceededReason;
}) => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  const roleView = queryView(
    useQuery({ ...roleOptions, staleTime: Number.POSITIVE_INFINITY }),
  );
  useQueryViewError(roleView, "UsageLimitNotice:role");
  const hasHostedEntitlement = useHasHostedEntitlement({
    canManageOrganization:
      roleView.type === "items" &&
      roleView.refetchError === undefined &&
      hasOrganizationManagementAccess(roleView.items),
    organizationId: activeOrganizationId,
  });

  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <p className="font-medium">{t(USAGE_LIMIT_TITLE_KEYS[reason])}</p>
      <p className="text-muted-foreground">
        {t(USAGE_LIMIT_DESCRIPTION_KEYS[reason])}
      </p>
      {hasHostedEntitlement && (
        <ManageHostedUsageButton
          className="w-fit"
          size="sm"
          variant="outline"
        />
      )}
    </div>
  );
};
