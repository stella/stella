import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { fetchOrgTwoFactorSettings } from "@/features/two-factor/two-factor-policy-api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** Every organization's two-factor settings, or one's. */
export const twoFactorSettingsKeys = {
  all: () => ["org-two-factor-settings"] as const,
  of: (organizationId: string) =>
    [...twoFactorSettingsKeys.all(), organizationId] as const,
};

/** The two-factor policy and how the members stand. */
export const twoFactorSettingsOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: twoFactorSettingsKeys.of(organizationId),
      queryFn: async ({ signal }) => await fetchOrgTwoFactorSettings(signal),
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );
