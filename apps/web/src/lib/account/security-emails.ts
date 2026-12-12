import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const securityEmailsOptions = (userId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["me", "security-emails", userId] as const,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.me["security-emails"].get({ fetch: { signal } }),
        ),
      staleTime: 10_000,
      refetchOnWindowFocus: true,
    }),
    { resources: [RESOURCE_TYPE.USER], scope: { type: "user", userId } },
  );
