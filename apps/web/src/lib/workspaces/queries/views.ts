import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { getMessageLocale } from "@/i18n/i18n-store";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import {
  type CachedWorkspaceView,
  selectAvailableWorkspaceViews,
  viewsRootKey,
} from "@/lib/workspaces/queries/views.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const viewsKeys = {
  // Locale-independent prefix. Mutations invalidate this so every cached locale
  // variant (`["views", workspaceId, lang]`) is dropped, not just the one
  // currently loaded — React Query matches `invalidateQueries` by prefix.
  all: viewsRootKey,
  // Default view names are localized server-side per Accept-Language, so the
  // cache identity must include the locale — otherwise switching language keeps
  // serving the previously-localized names until an unrelated refetch. Use
  // the loaded language (not the one loading): the request's Accept-Language
  // comes from getFormattingLocale(), which reads it, so the key must match
  // the locale actually used for the response. Read here rather than threaded
  // through callers so the query stays on one key.
  localized: (workspaceId: string) => [
    ...viewsKeys.all(workspaceId),
    getMessageLocale(),
  ],
};

export const viewsOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: viewsKeys.localized(workspaceId),
      queryFn: async ({ signal }): Promise<CachedWorkspaceView[]> => {
        const response = await api
          .views({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      select: selectAvailableWorkspaceViews,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // A layout names no column that is gone.
      resources: [RESOURCE_TYPE.WORKSPACE_VIEW, RESOURCE_TYPE.PROPERTY],
      scope: { type: "workspace", workspaceId },
    },
  );
