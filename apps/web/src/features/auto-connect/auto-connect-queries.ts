import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { fetchOrgAutoConnectSettings } from "@/features/auto-connect/auto-connect-api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** Every organization's auto-connect settings, or one's. */
export const autoConnectSettingsKeys = {
  all: () => ["org-auto-connect-settings"] as const,
  of: (organizationId: string) =>
    [...autoConnectSettingsKeys.all(), organizationId] as const,
};

/** The auto-connect settings an administrator reads. */
export const autoConnectSettingsOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: autoConnectSettingsKeys.of(organizationId),
      queryFn: async ({ signal }) => await fetchOrgAutoConnectSettings(signal),
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );
