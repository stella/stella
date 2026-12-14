import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { fetchMemoriesPage, fetchMemoryPreferences } from "@/lib/memory-api";
import type { MemoryScope, MemoryStatus } from "@/lib/memory-api";

export type {
  MemoryListItem,
  MemoryReadMode,
  MemoryScope,
} from "@/lib/memory-api";

const MEMORIES_PAGE_SIZE = 50;
const INITIAL_PAGE_CURSOR = "";

type MemoriesPageKey = {
  activeOrganizationId: string;
  scope?: MemoryScope | undefined;
  status?: MemoryStatus | undefined;
  userId: string;
  workspaceId?: string | undefined;
};

export const memoriesKeys = {
  all: (activeOrganizationId: string) =>
    ["memories", activeOrganizationId] as const,
  preferences: (activeOrganizationId: string, userId: string) =>
    [...memoriesKeys.all(activeOrganizationId), userId, "preferences"] as const,
  list: (key: MemoriesPageKey) => [
    ...memoriesKeys.all(key.activeOrganizationId),
    key.userId,
    "list",
    key.scope ?? "any-scope",
    key.status ?? "any-status",
    key.workspaceId ?? "any-workspace",
  ],
};

type MemoryPreferencesOptionsInput = {
  activeOrganizationId: string;
  userId: string;
};

export const memoryPreferencesOptions = ({
  activeOrganizationId,
  userId,
}: MemoryPreferencesOptionsInput) =>
  queryOptions({
    queryKey: memoriesKeys.preferences(activeOrganizationId, userId),
    queryFn: async ({ signal }) => await fetchMemoryPreferences({ signal }),
  });

type MemoriesOptionsInput = MemoriesPageKey;

export const memoriesOptions = ({
  activeOrganizationId,
  scope,
  status,
  userId,
  workspaceId,
}: MemoriesOptionsInput) =>
  infiniteQueryOptions({
    queryKey: memoriesKeys.list({
      activeOrganizationId,
      scope,
      status,
      userId,
      workspaceId,
    }),
    queryFn: async ({ pageParam, signal }) =>
      await fetchMemoriesPage({
        cursor: pageParam === INITIAL_PAGE_CURSOR ? null : pageParam,
        limit: MEMORIES_PAGE_SIZE,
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
