import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { pushEach } from "@stll/collections";

import { api } from "@/lib/api";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import {
  nullableStringCursorSeed,
  visitCursorPages,
} from "@/lib/infinite-query";
import { legalListsQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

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
  resourceQueryOptions(
    queryOptions({
      queryKey: legalListKeys.all(workspaceId),
      queryFn: async ({ signal }) => {
        const readPage = async (cursor: string | undefined) =>
          unwrapApiResponse(
            await api
              .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })
              .get({
                query: {
                  limit: 100,
                  status: "active",
                  ...(cursor !== undefined && { cursor }),
                },
                fetch: { signal },
              }),
          );
        const items: Awaited<ReturnType<typeof readPage>>["items"] = [];
        await visitCursorPages({
          getPage: readPage,
          visit: (page) => {
            pushEach(items, page.items);
          },
        });
        return { items };
      },
    }),
    {
      resources: [RESOURCE_TYPE.LEGAL_LIST],
      scope: { type: "workspace", workspaceId },
    },
  );

export const legalListOptions = (workspaceId: string, listId: string) =>
  resourceQueryOptions(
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
    }),
    {
      // Its columns carry the property's name, and its count follows the items.
      resources: [
        RESOURCE_TYPE.LEGAL_LIST,
        RESOURCE_TYPE.PROPERTY,
        RESOURCE_TYPE.ENTITY,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

type LegalListViewer = {
  userId: string;
  organizationId: string;
};

type LegalListItemsOrder = "position" | "date";

type LegalListItemsOptionsInput = {
  workspaceId: string;
  listId: string;
  /** By place in the list, or by when it happened or is due. */
  order?: LegalListItemsOrder;
  viewer: LegalListViewer;
};

export const legalListItemsOptions = ({
  workspaceId,
  listId,
  order = "position",
  viewer,
}: LegalListItemsOptionsInput) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...legalListKeys.items(workspaceId, listId),
        viewer.userId,
        viewer.organizationId,
        order,
      ],
      queryFn: async ({ signal, pageParam }) => {
        const response = await api
          .lists({ workspaceId: toSafeId<"workspace">(workspaceId) })({
            listId: toSafeId<"legalList">(listId),
          })
          .items.get({
            query: {
              limit: 200,
              order,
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
    }),
    {
      // An item is an entity with its name, status and column values, and names
      // its first source document.
      resources: [
        RESOURCE_TYPE.LEGAL_LIST,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

/** How often a list re-reads its runs while stella is still producing one. */
const GENERATION_POLL_INTERVAL_MS = 2500;

export const legalListGenerationsOptions = (
  workspaceId: string,
  listId: string,
) =>
  resourceQueryOptions(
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
    }),
    {
      resources: [RESOURCE_TYPE.LEGAL_LIST],
      scope: { type: "workspace", workspaceId },
    },
  );

export const legalListCandidatesOptions = (
  workspaceId: string,
  listId: string,
  runId: string,
) =>
  resourceQueryOptions(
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
    }),
    {
      resources: [RESOURCE_TYPE.LEGAL_LIST],
      scope: { type: "workspace", workspaceId },
    },
  );

type LegalListItemOptionsInput = LegalListItemsOptionsInput & {
  itemEntityId: string;
};

export const legalListSourcesOptions = ({
  workspaceId,
  listId,
  itemEntityId,
  viewer,
}: LegalListItemOptionsInput) =>
  resourceQueryOptions(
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
    }),
    {
      // A deleted document takes the sources that point at it along.
      resources: [RESOURCE_TYPE.LEGAL_LIST, RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export const legalListActivityOptions = ({
  workspaceId,
  listId,
  itemEntityId,
  viewer,
}: LegalListItemOptionsInput) =>
  resourceQueryOptions(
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
    }),
    {
      resources: [RESOURCE_TYPE.LEGAL_LIST, RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
      // Each entry names who acted.
      organizationReads: {
        organizationId: viewer.organizationId,
        resources: [RESOURCE_TYPE.USER],
      },
    },
  );
