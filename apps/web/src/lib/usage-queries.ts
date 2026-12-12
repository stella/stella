import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { env } from "@/env";
import { api } from "@/lib/api";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import type { QueryOptionsInput } from "@/lib/react-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type UsageEntitlementKey = {
  organizationId: string;
};

const usageEntitlementKeys = {
  all: ["usage", "entitlement"] as const,
  byOrganization: ({ organizationId }: UsageEntitlementKey) => [
    ...usageEntitlementKeys.all,
    organizationId,
  ],
};

type UsageEntitlementOptionsInput = QueryOptionsInput<UsageEntitlementKey>;

/** The org's usage entitlement state; `{ entitlement: null }` when absent. */
type UsageEntitlementResponse = NonNullable<
  Awaited<ReturnType<typeof api.usage.entitlement.get>>["data"]
>;

export type UsageEntitlement = Exclude<
  UsageEntitlementResponse,
  { entitlement: null }
>;

const fetchUsageEntitlement = async ({
  signal,
}: {
  signal: AbortSignal;
}): Promise<UsageEntitlementResponse> => {
  // Imperative loader prefetches ignore `enabled`; enforce the flag here too.
  if (!env.VITE_FEATURE_USAGE) {
    return { entitlement: null };
  }
  const response = await api.usage.entitlement.get({
    fetch: { signal },
  });
  return unwrapApiResponse(response);
};

export const usageEntitlementOptions = ({
  organizationId,
}: UsageEntitlementOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: usageEntitlementKeys.byOrganization({ organizationId }),
      queryFn: fetchUsageEntitlement,
      enabled: env.VITE_FEATURE_USAGE,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId },
    },
  );

type UsageLaneKey = {
  organizationId: string;
  userId: string;
};

const usageLaneKeys = {
  all: ["usage", "lane"] as const,
  byOrganization: ({ organizationId, userId }: UsageLaneKey) => [
    ...usageLaneKeys.all,
    organizationId,
    userId,
  ],
};

type UsageLaneOptionsInput = QueryOptionsInput<UsageLaneKey>;

/**
 * The calling user's own budget-lane state; `{ budgets: null }` when the
 * organization's plan declares no per-user budgets.
 */
type UsageLaneResponse = NonNullable<
  Awaited<ReturnType<typeof api.usage.lane.get>>["data"]
>;

const fetchUsageLane = async ({
  signal,
}: {
  signal: AbortSignal;
}): Promise<UsageLaneResponse> => {
  if (!env.VITE_FEATURE_USAGE) {
    return { budgets: null };
  }
  const response = await api.usage.lane.get({
    fetch: { signal },
  });
  return unwrapApiResponse(response);
};

/**
 * Budget counters move with every chat turn, so this state goes stale
 * almost immediately; hold it just long enough to survive a remount.
 */
const USAGE_LANE_STALE_TIME_MS = 30_000;

export const usageLaneOptions = ({
  organizationId,
  userId,
}: UsageLaneOptionsInput) =>
  queryOptions({
    queryKey: usageLaneKeys.byOrganization({ organizationId, userId }),
    queryFn: fetchUsageLane,
    enabled: env.VITE_FEATURE_USAGE,
    staleTime: USAGE_LANE_STALE_TIME_MS,
  });

type OrganizationAccessKey = {
  organizationId: string;
};

const organizationAccessKeys = {
  all: ["usage", "access"] as const,
  byOrganization: ({ organizationId }: OrganizationAccessKey) => [
    ...organizationAccessKeys.all,
    organizationId,
  ],
};

type OrganizationAccessOptionsInput = QueryOptionsInput<OrganizationAccessKey>;

export const organizationAccessOptions = ({
  organizationId,
}: OrganizationAccessOptionsInput) =>
  queryOptions({
    queryKey: organizationAccessKeys.byOrganization({ organizationId }),
    retry: shouldRetryAPIRequest,
    queryFn: async ({ signal }) =>
      unwrapApiResponse(await api.usage.access.get({ fetch: { signal } })),
  });
