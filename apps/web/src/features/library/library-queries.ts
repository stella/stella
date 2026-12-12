import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

export const libraryKeys = {
  all: (organizationId: string) => ["library", organizationId] as const,
  works: (organizationId: string, q?: string) =>
    [...libraryKeys.all(organizationId), "works", q ?? ""] as const,
  work: (organizationId: string, workId: string) =>
    [...libraryKeys.all(organizationId), "work", workId] as const,
};

export const libraryWorksOptions = (organizationId: string, q?: string) =>
  queryOptions({
    queryKey: libraryKeys.works(organizationId, q),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library.works.get({
          query: q && q.trim().length > 0 ? { q: q.trim() } : {},
          fetch: { signal },
        }),
      ),
    staleTime: STALE_TIME.FIVE.MINUTES,
  });

export const libraryWorkOptions = (organizationId: string, workId: string) =>
  queryOptions({
    queryKey: libraryKeys.work(organizationId, workId),
    queryFn: async ({ signal }) =>
      unwrapApiResponse(
        await api.library
          .works({ workId: toSafeId<"libraryWork">(workId) })
          .get({ fetch: { signal } }),
      ),
    staleTime: STALE_TIME.FIVE.MINUTES,
  });
