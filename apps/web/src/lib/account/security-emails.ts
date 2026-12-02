import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";

export const securityEmailsOptions = (userId: string) =>
  queryOptions({
    queryKey: ["account", "security-emails", userId] as const,
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.me["security-emails"].get({ fetch: { signal } }),
      ),
    staleTime: 10_000,
    refetchOnWindowFocus: true,
  });
