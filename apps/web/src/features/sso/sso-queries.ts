import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { fetchOrgSsoSettings } from "@/features/sso/sso-api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** Every organization's SSO settings, or one's. */
export const ssoSettingsKeys = {
  all: () => ["org-sso-settings"] as const,
  of: (organizationId: string) =>
    [...ssoSettingsKeys.all(), organizationId] as const,
};

/** The SSO settings an administrator reads. */
export const ssoSettingsOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ssoSettingsKeys.of(organizationId),
      queryFn: async ({ signal }) => await fetchOrgSsoSettings(signal),
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );
