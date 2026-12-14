import { infiniteQueryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { fetchMemoriesPage } from "@/lib/memory-api";
import type { MemoryScope, MemoryStatus } from "@/lib/memory-api";

export type { MemoryListItem, MemoryScope } from "@/lib/memory-api";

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
  all: (activeOrganizationId: string) =>
    ["memories", activeOrganizationId] as const,
  list: (key: MemoriesPageKey) => [
    ...memoriesKeys.all(key.activeOrganizationId),
    key.userId,
    "list",
    key.scope ?? "any-scope",
    key.status ?? "any-status",
    key.workspaceId ?? "any-workspace",
    key.query ?? "any-text",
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
}: MemoriesOptionsInput) =>
  infiniteQueryOptions({
    queryKey: memoriesKeys.list({
      activeOrganizationId,
      query,
      scope,
      status,
      userId,
      workspaceId,
    }),
    queryFn: async ({ pageParam, signal }) =>
      await fetchMemoriesPage({
        cursor: pageParam === INITIAL_PAGE_CURSOR ? null : pageParam,
        limit: MEMORIES_PAGE_SIZE,
        query,
        scope,
        signal,
        status,
        workspaceId,
      }),
    initialPageParam: INITIAL_PAGE_CURSOR,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
  });

export const invalidateMemories = async (
  queryClient: QueryClient,
  activeOrganizationId: string,
) =>
  await queryClient.invalidateQueries({
    queryKey: memoriesKeys.all(activeOrganizationId),
  });
