import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { api } from "@/lib/api";
import { BOOT_QUERY_RETRY } from "@/lib/auth-queries";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * Whether the active organization asks this account to set up two-factor
 * before anything else. Keyed by organization: switching organizations
 * reads the new one's requirement.
 */
/** Every organization's requirement for the account, or one's. */
export const twoFactorRequirementKeys = {
  all: () => ["two-factor-requirement"] as const,
  of: (userId: string, organizationId: string) =>
    [...twoFactorRequirementKeys.all(), userId, organizationId] as const,
};

export const twoFactorRequirementOptions = ({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: twoFactorRequirementKeys.of(userId, organizationId),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.me["two-factor-requirement"].get({ fetch: { signal } }),
        ),
      // The signed-in frame waits on it before rendering: fail fast.
      retry: BOOT_QUERY_RETRY,
    }),
    {
      resources: [RESOURCE_TYPE.USER],
      scope: { type: "user", userId },
      // The organization's policy decides what it asks of the account.
      organizationReads: {
        organizationId,
        resources: [RESOURCE_TYPE.ORGANIZATION],
      },
    },
  );
