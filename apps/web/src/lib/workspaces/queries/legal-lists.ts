import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { pushEach } from "@stll/collections";

import { api } from "@/lib/api";
import { toAPIError } from "@/lib/errors/api";
import { nullableStringCursorSeed } from "@/lib/infinite-query";
import { legalListsQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";

export const legalListKeys = {
  all: legalListsQueryRoot,
  detail: (workspaceId: string, listId: string) => [
    ...legalListKeys.all(workspaceId),
    listId,
  ],
  items: (workspaceId: string, listId: string) => [
    ...legalListKeys.detail(workspaceId, listId),
    "items",
  ],
  generations: (workspaceId: string, listId: string) => [
    ...legalListKeys.detail(workspaceId, listId),
    "generations",
  ],
  candidates: (workspaceId: string, listId: string, runId: string) => [
    ...legalListKeys.generations(workspaceId, listId),
    runId,
    "candidates",
  ],
  sources: (workspaceId: string, listId: string, itemEntityId: string) => [
    ...legalListKeys.items(workspaceId, listId),
    itemEntityId,
    "sources",
  ],
  activity: (workspaceId: string, listId: string, itemEntityId: string) => [
    ...legalListKeys.items(workspaceId, listId),
    itemEntityId,
    "activity",
  ],
};

export const legalListsOptions = (workspaceId: string) =>
  queryOptions({
    queryKey: legalListKeys.all(workspaceId),
    queryFn: async ({ signal }) => {
      const firstResponse = await api
        .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .get({
          query: { limit: 100, status: "active" },
          fetch: { signal },
        });
      if (firstResponse.error) {
        throw toAPIError(firstResponse.error);
      }
      const items = [...firstResponse.data.items];
      let cursor = firstResponse.data.nextCursor ?? undefined;
      while (cursor !== undefined) {
        // oxlint-disable-next-line no-network-await-in-loop/no-network-await-in-loop -- cursor pagination: the next page needs this response's cursor
        const response = await api
          .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .get({
            query: {
              limit: 100,
              status: "active",
              cursor,
            },
            fetch: { signal },
          });
        if (response.error) {
          throw toAPIError(response.error);
        }
        pushEach(items, response.data.items);
        cursor = response.data.nextCursor ?? undefined;
      }
      return { items };
    },
  });

export const legalListOptions = (workspaceId: string, listId: string) =>
  queryOptions({
    queryKey: legalListKeys.detail(workspaceId, listId),
    queryFn: async ({ signal }) => {
      const response = await api
        .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })({
          listId: toSafeId<"legalList">(listId),
        })
        .get({ fetch: { signal } });
      if (response.error) {
        throw toAPIError(response.error);
      }
      return response.data;
    },
    enabled: listId.length > 0,
  });

type LegalListViewer = {
  userId: string;
  organizationId: string;
};

type LegalListItemsOptionsInput = {
  workspaceId: string;
  listId: string;
  viewer: LegalListViewer;
};

export const legalListItemsOptions = ({
  workspaceId,
  listId,
  viewer,
}: LegalListItemsOptionsInput) =>
  infiniteQueryOptions({
    queryKey: [
      ...legalListKeys.items(workspaceId, listId),
      viewer.userId,
      viewer.organizationId,
    ],
    queryFn: async ({ signal, pageParam }) => {
      const response = await api
        .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })({
          listId: toSafeId<"legalList">(listId),
        })
        .items.get({
          query: {
            limit: 200,
            ...(pageParam && { cursor: pageParam }),
          },
          fetch: { signal },
        });
      if (response.error) {
        throw toAPIError(response.error);
      }
      return response.data;
    },
    initialPageParam: nullableStringCursorSeed(),
    getNextPageParam: (page) => page.nextCursor,
    enabled: listId.length > 0,
  });

/** How often a list re-reads its runs while stella is still producing one. */
const GENERATION_POLL_INTERVAL_MS = 2500;

export const legalListGenerationsOptions = (
  workspaceId: string,
  listId: string,
) =>
  queryOptions({
    queryKey: legalListKeys.generations(workspaceId, listId),
    queryFn: async ({ signal }) => {
      const response = await api
        .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })({
          listId: toSafeId<"legalList">(listId),
        })
        .generations.get({ query: { limit: 20 }, fetch: { signal } });
      if (response.error) {
        throw toAPIError(response.error);
      }
      return response.data;
    },
    enabled: listId.length > 0,
    // Only stella's own runs settle by themselves; an external producer's
    // run stays open until that client submits, so it is not polled.
    refetchIntervalInBackground: true,
    refetchInterval: (query) =>
      query.state.data?.items.some(
        (run) =>
          run.producer === "stella" &&
          (run.status === "queued" || run.status === "running"),
      )
        ? GENERATION_POLL_INTERVAL_MS
        : false,
  });

export const legalListCandidatesOptions = (
  workspaceId: string,
  listId: string,
  runId: string,
) =>
  queryOptions({
    queryKey: legalListKeys.candidates(workspaceId, listId, runId),
    queryFn: async ({ signal }) => {
      const response = await api
        .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })({
          listId: toSafeId<"legalList">(listId),
        })
        .generations({
          runId: toSafeId<"legalListGenerationRun">(runId),
        })
        .candidates.get({ query: { limit: 200 }, fetch: { signal } });
      if (response.error) {
        throw toAPIError(response.error);
      }
      return response.data;
    },
    enabled: listId.length > 0 && runId.length > 0,
  });

type LegalListItemOptionsInput = LegalListItemsOptionsInput & {
  itemEntityId: string;
};

export const legalListSourcesOptions = ({
  workspaceId,
  listId,
  itemEntityId,
  viewer,
}: LegalListItemOptionsInput) =>
  queryOptions({
    queryKey: [
      ...legalListKeys.sources(workspaceId, listId, itemEntityId),
      viewer.userId,
      viewer.organizationId,
    ],
    queryFn: async ({ signal }) => {
      const response = await api
        .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })({
          listId: toSafeId<"legalList">(listId),
        })
        .items({ itemEntityId: toSafeId<"entity">(itemEntityId) })
        .sources.get({ query: { limit: 200 }, fetch: { signal } });
      if (response.error) {
        throw toAPIError(response.error);
      }
      return response.data;
    },
    enabled: itemEntityId.length > 0,
  });

export const legalListActivityOptions = ({
  workspaceId,
  listId,
  itemEntityId,
  viewer,
}: LegalListItemOptionsInput) =>
  queryOptions({
    queryKey: [
      ...legalListKeys.activity(workspaceId, listId, itemEntityId),
      viewer.userId,
      viewer.organizationId,
    ],
    queryFn: async ({ signal }) => {
      const response = await api
        .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })({
          listId: toSafeId<"legalList">(listId),
        })
        .items({ itemEntityId: toSafeId<"entity">(itemEntityId) })
        .activity.get({ query: { limit: 50 }, fetch: { signal } });
      if (response.error) {
        throw toAPIError(response.error);
      }
      return response.data;
    },
    enabled: itemEntityId.length > 0,
  });
