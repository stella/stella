import { queryOptions, type UseQueryResult } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { env } from "@/env";
import { api } from "@/lib/api";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const hasCurrentActivity = (
  query: Pick<UseQueryResult, "status" | "fetchStatus" | "isPlaceholderData">,
) =>
  query.status === "success" &&
  query.fetchStatus === "idle" &&
  !query.isPlaceholderData;

type ActivitySelection = {
  summary?: boolean;
  protectedMode: boolean;
  organizationId: string;
  userId: string;
  month: string;
  audience: "organization" | "self";
};

export const monthlyActivityOptions = ({
  summary = false,
  protectedMode,
  organizationId,
  userId,
  month,
  audience,
}: ActivitySelection) =>
  resourceQueryOptions(
    queryOptions({
      // Two administrators in one organization can see different matters.
      queryKey: [
        "usage",
        "activity",
        organizationId,
        userId,
        audience,
        month,
        summary,
        protectedMode,
      ],
      queryFn: async ({ signal }) => {
        if (!env.VITE_FEATURE_USAGE) {
          return null;
        }

        return audience === "self"
          ? unwrapApiResponse(
              await api.usage.activity.self.get({
                query: {
                  month,
                  ...(summary ? { summary: "true" as const } : {}),
                },
                fetch: { signal },
              }),
            )
          : unwrapApiResponse(
              await api.usage.activity.get({
                query: {
                  month,
                  ...(summary ? { summary: "true" as const } : {}),
                },
                fetch: { signal },
              }),
            );
      },
      enabled: env.VITE_FEATURE_USAGE,
      retry: shouldRetryAPIRequest,
      gcTime: 0,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION, RESOURCE_TYPE.WORKSPACE],
      scope: { type: "organization", organizationId, userId },
    },
  );

export type ActivityReport = Extract<
  NonNullable<Awaited<ReturnType<typeof api.usage.activity.get>>["data"]>,
  { type: "activity" }
>;
