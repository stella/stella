import { infiniteQueryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { clampMemorySearch } from "@stll/api-contract/memory-search";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";

import { fetchMemoriesPage, memoriesRootKey } from "@/lib/memory-api";
import type { MemoryScope, MemoryStatus } from "@/lib/memory-api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type { MemoryListItem, MemoryScope } from "@/lib/memory-api";

/** Both independent cursors are visible on the first paint. */
export const INITIAL_MEMORY_STATUSES = {
  suggestions: "suggested",
  list: "active",
} as const;

const MEMORIES_PAGE_SIZE = 50;
const INITIAL_PAGE_CURSOR = "";

type MemoriesPageKey = {
  activeOrganizationId: string;
  /** Words the memory contains; omitted lists every memory. */
  query?: string | undefined;
  scope?: MemoryScope | undefined;
  status?: MemoryStatus | undefined;
  userId: string;
  workspaceId?: string | undefined;
};

/**
 * Keeps a list on screen while only its search changes, so typing does not
 * flash the loading cards; another tab, matter or view shows its own loading
 * state rather than the previous list.
 */
export const keepListWhileSearching = <TData>(
  previousData: TData | undefined,
  previousQuery: { queryKey: readonly unknown[] } | undefined,
  queryKey: readonly unknown[],
): TData | undefined => {
  if (previousQuery === undefined) {
    return undefined;
  }
  const withoutSearch = (key: readonly unknown[]) => key.slice(0, -1);
  const previous = withoutSearch(previousQuery.queryKey);
  const current = withoutSearch(queryKey);
  return previous.length === current.length &&
    previous.every((part, index) => part === current[index])
    ? previousData
    : undefined;
};

export const memoriesKeys = {
  all: memoriesRootKey,
  list: (key: MemoriesPageKey) => [
    ...memoriesKeys.all(key.activeOrganizationId),
    key.userId,
    "list",
    key.scope ?? "any-scope",
    key.status ?? "any-status",
    key.workspaceId ?? "any-workspace",
    // No search is null: any text, "any-text" included, is a search.
    key.query ?? null,
  ],
};

type MemoriesOptionsInput = MemoriesPageKey;

export const memoriesOptions = ({
  activeOrganizationId,
  query,
  scope,
  status,
  userId,
  workspaceId,
}: MemoriesOptionsInput) => {
  // One clamp for the cache key and the request, so a search the list cannot
  // take is cut, not refused, and a cut search reuses its cached page.
  const search = query === undefined ? "" : clampMemorySearch(query);
  return resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: memoriesKeys.list({
        activeOrganizationId,
        ...(search !== "" && { query: search }),
        scope,
        status,
        userId,
        workspaceId,
      }),
      queryFn: async ({ pageParam, signal }) =>
        await fetchMemoriesPage({
          cursor: pageParam === INITIAL_PAGE_CURSOR ? null : pageParam,
          limit: MEMORIES_PAGE_SIZE,
          ...(search !== "" && { query: search }),
          scope,
          signal,
          status,
          workspaceId,
        }),
      initialPageParam: INITIAL_PAGE_CURSOR,
      getNextPageParam: (lastPage) => lastPage.nextCursor,
    }),
    {
      resources: [RESOURCE_TYPE.AI_MEMORY],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
  );
};

export const invalidateMemories = async (
  queryClient: QueryClient,
  activeOrganizationId: string,
) =>
  await queryClient.invalidateQueries({
    queryKey: memoriesKeys.all(activeOrganizationId),
  });
