import type { QueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

export const memoriesRootKey = (activeOrganizationId: string) =>
  ["memories", activeOrganizationId] as const;

export const invalidateMemories = async (
  queryClient: QueryClient,
  activeOrganizationId: string,
) =>
  await queryClient.invalidateQueries({
    queryKey: memoriesRootKey(activeOrganizationId),
  });

export const WORKSPACE_NAVIGATION_STATUS_SCOPE = {
  ACTIVE: "active",
  ACTIVE_AND_ARCHIVED: "active-and-archived",
} as const;

type WorkspaceNavigationStatusScope =
  (typeof WORKSPACE_NAVIGATION_STATUS_SCOPE)[keyof typeof WORKSPACE_NAVIGATION_STATUS_SCOPE];

export type MemoryScope = "organization" | "user" | "workspace";
export type MemoryStatus = "suggested" | "active" | "archived";
type MemoryKind =
  "preference" | "instruction" | "fact" | "decision" | "relationship";

type FetchMemoriesPageOptions = {
  cursor: string | null;
  limit: number;
  /** Words the memory contains; omitted lists every memory. */
  query?: string | undefined;
  scope?: MemoryScope | undefined;
  signal?: AbortSignal | undefined;
  status?: MemoryStatus | undefined;
  workspaceId?: string | undefined;
};

export const fetchMemoriesPage = async ({
  cursor,
  limit,
  query,
  scope,
  signal,
  status,
  workspaceId,
}: FetchMemoriesPageOptions) => {
  const response = await api.memories.get({
    ...(signal ? { fetch: { signal } } : {}),
    query: {
      limit,
      ...(cursor !== null ? { cursor } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(workspaceId !== undefined
        ? { workspaceId: toSafeId<"workspace">(workspaceId) }
        : {}),
    },
  });
  return unwrapApiResponse(response);
};

type MemoriesPage = Awaited<ReturnType<typeof fetchMemoriesPage>>;
export type MemoryListItem = MemoriesPage["items"][number];

type CreateMemoryOptions =
  | {
      content: string;
      kind: MemoryKind;
      scope: "user";
      workspaceId?: never;
    }
  | {
      content: string;
      kind: MemoryKind;
      scope: "workspace";
      workspaceId: string;
    };

export const createMemory = async (options: CreateMemoryOptions) => {
  const response = await api.memories.post(
    options.scope === "workspace"
      ? {
          ...options,
          workspaceId: toSafeId<"workspace">(options.workspaceId),
        }
      : options,
  );
  return unwrapApiResponse(response);
};

type CreateFirmMemoryOptions = {
  content: string;
  kind: "preference" | "instruction";
};

export const createFirmMemory = async (options: CreateFirmMemoryOptions) => {
  const response = await api.memories.firm.post(options);
  return unwrapApiResponse(response);
};

type UpdateMemoryOptions = {
  body: {
    content?: string | undefined;
    pinned?: boolean | undefined;
    status?: "active" | "archived" | undefined;
  };
  memoryId: string;
};

export const updateMemory = async ({ body, memoryId }: UpdateMemoryOptions) => {
  const response = await api
    .memories({
      memoryId: toSafeId<"aiMemory">(memoryId),
    })
    .patch({
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
    });
  return unwrapApiResponse(response);
};

type WidenMemoryOptions = {
  /** The text the person confirmed; the server refuses any other. */
  content: string;
  memoryId: string;
};

export const widenMemory = async ({ content, memoryId }: WidenMemoryOptions) =>
  await invokeAppOnlyWrite("memories.use-everywhere", async () => {
    const memory = api.memories({ memoryId: toSafeId<"aiMemory">(memoryId) });
    const response = await memory["use-everywhere"].post({ content });
    return unwrapApiResponse(response);
  });

export const fetchMemoryById = async (
  memoryId: string,
  options?: { signal?: AbortSignal | undefined },
) => {
  const response = await api
    .memories({
      memoryId: toSafeId<"aiMemory">(memoryId),
    })
    .get(options?.signal ? { fetch: { signal: options.signal } } : undefined);
  return unwrapApiResponse(response);
};

export const deleteMemory = async (memoryId: string) => {
  const response = await api
    .memories({
      memoryId: toSafeId<"aiMemory">(memoryId),
    })
    .delete();
  return unwrapApiResponse(response);
};

export type BulkMemoryAction = "archive" | "delete";

type BulkMutateMemoriesOptions = {
  action: BulkMemoryAction;
  ids: readonly string[];
};

export const bulkMutateMemories = async ({
  action,
  ids,
}: BulkMutateMemoriesOptions) =>
  await invokeAppOnlyWrite("memories.bulk", async () => {
    const response = await api.memories.bulk.post({
      action,
      ids: ids.map((id) => toSafeId<"aiMemory">(id)),
    });
    return unwrapApiResponse(response);
  });

type FetchWorkspaceNavigationPageArgs = {
  cursor?: string | undefined;
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
  statusScope: WorkspaceNavigationStatusScope;
};

export const fetchWorkspaceNavigationPage = async ({
  cursor,
  limit,
  signal,
  statusScope,
}: FetchWorkspaceNavigationPageArgs) => {
  const response = await api.workspaces.navigation.get({
    ...(signal ? { fetch: { signal } } : {}),
    query: {
      statusScope,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
  });
  const page = unwrapApiResponse(response);
  const restoreDates = (item: (typeof page.items)[number]) => ({
    ...item,
    lastActivityAt: new Date(item.lastActivityAt),
  });
  return {
    ...page,
    items: page.items.map(restoreDates),
    workspaces: page.workspaces.map(restoreDates),
  };
};

type WorkspaceNavigationPage = Awaited<
  ReturnType<typeof fetchWorkspaceNavigationPage>
>;
export type WorkspaceNavigationItem = WorkspaceNavigationPage["items"][number];
