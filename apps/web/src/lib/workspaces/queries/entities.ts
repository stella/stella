import { useDeferredValue } from "react";

import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import {
  isEntityPriority,
  isTaskStatus,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { isListItemType } from "@stll/api-contract/entity-options";
import { pushEach } from "@stll/collections";

import { api } from "@/lib/api";
import { normalizeOptionalArray } from "@/lib/arrays";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed, visitCursorPages } from "@/lib/infinite-query";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import type { QueryOptionsInput } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import type {
  WorkspaceCellMetadata,
  WorkspaceEntity,
  WorkspaceField,
} from "@/lib/types";
import {
  DEFAULT_ENTITY_VIEW_PAGE_SIZE,
  DEFAULT_ENTITY_WINDOW_SIZE,
  entitiesKeys,
  keepsRowsAcrossFind,
  normalizeFind,
  normalizeVisibleFieldIds,
  visibleEntityFieldIds,
} from "@/lib/workspaces/queries/entities.logic";
import type {
  EntitiesFindKey,
  EntitiesPageKey,
  EntitiesWindowKey,
  FilesystemEntitiesKey,
  GroupCountsKey,
  KanbanGroupKey,
} from "@/lib/workspaces/queries/entities.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export { DEFAULT_ENTITY_WINDOW_SIZE, entitiesKeys, visibleEntityFieldIds };

type EntitiesOptionsInput = QueryOptionsInput<EntitiesPageKey>;
export type EntitiesWindowOptionsInput = QueryOptionsInput<EntitiesWindowKey>;
type FilesystemEntitiesOptionsInput = QueryOptionsInput<FilesystemEntitiesKey>;
export type KanbanGroupOptionsInput = QueryOptionsInput<KanbanGroupKey>;
export type GroupCountsOptionsInput = QueryOptionsInput<GroupCountsKey>;

/**
 * The find field a request body carries, branded. Absent when the term is
 * blank, so a bar that is open but empty sends nothing.
 */
const findRequestFields = ({ find }: EntitiesFindKey) => {
  const normalized = normalizeFind(find);
  if (!normalized) {
    return {};
  }
  return {
    find: {
      scope: {
        propertyIds: normalized.scope.propertyIds.map((propertyId) =>
          toSafeId<"property">(propertyId),
        ),
        type: normalized.scope.type,
      },
      term: normalized.term,
    },
  };
};

type RawWorkspaceEntity = Omit<
  WorkspaceEntity,
  | "entityId"
  | "parentId"
  | "status"
  | "priority"
  | "listItemType"
  | "fields"
  | "cellMetadata"
> & {
  entityId: string;
  parentId: string | null;
  status: unknown;
  priority: unknown;
  listItemType: unknown;
  fields: {
    id: string;
    propertyId: string;
    entityId: string;
    content: WorkspaceField["content"];
    aiSettlement?: WorkspaceField["aiSettlement"];
    ocrExportStatus?: WorkspaceField["ocrExportStatus"];
  }[];
  cellMetadata: {
    propertyId: string;
    metadata: WorkspaceCellMetadata;
  }[];
};

export const toWorkspaceEntity = (
  entity: RawWorkspaceEntity,
): WorkspaceEntity => {
  const { fields: rawFields } = entity;
  const fields: WorkspaceEntity["fields"] = Object.fromEntries(
    rawFields.map((field) => {
      const propertyId = toSafeId<"property">(field.propertyId);
      return [
        propertyId,
        {
          id: toSafeId<"field">(field.id),
          entityId: toSafeId<"entity">(field.entityId),
          propertyId,
          content: field.content,
          ...(field.aiSettlement === undefined
            ? {}
            : { aiSettlement: field.aiSettlement }),
          ocrExportStatus: field.ocrExportStatus ?? "unavailable",
        },
      ] as const;
    }),
  );
  const cellMetadata: WorkspaceEntity["cellMetadata"] = Object.fromEntries(
    entity.cellMetadata.map((entry) => [
      toSafeId<"property">(entry.propertyId),
      entry.metadata,
    ]),
  );
  return {
    entityId: toSafeId<"entity">(entity.entityId),
    kind: entity.kind,
    name: entity.name,
    parentId:
      entity.parentId === null ? null : toSafeId<"entity">(entity.parentId),
    createdAt: entity.createdAt,
    createdBy: entity.createdBy,
    createdByUserId: entity.createdByUserId,
    createdByImage: entity.createdByImage,
    createdByDeletedAt: entity.createdByDeletedAt,
    updatedAt: entity.updatedAt,
    version: entity.version,
    currentVersionReference: entity.currentVersionReference,
    // These columns are varchar for backwards compatibility. Treat unknown
    // wire values as absent at this boundary so consumers cannot render an
    // unhandled task state accidentally.
    status: isTaskStatus(entity.status) ? entity.status : null,
    priority: isEntityPriority(entity.priority) ? entity.priority : null,
    listItemType: isListItemType(entity.listItemType)
      ? entity.listItemType
      : null,
    dueDate: entity.dueDate,
    agendaKind: entity.agendaKind,
    startAt: entity.startAt,
    endAt: entity.endAt,
    occurredAt: entity.occurredAt,
    remindAt: entity.remindAt,
    allDay: entity.allDay,
    timeZone: entity.timeZone,
    location: entity.location,
    onlineMeetingUrl: entity.onlineMeetingUrl,
    availability: entity.availability,
    sensitivity: entity.sensitivity,
    organizer: entity.organizer,
    attendees: entity.attendees,
    recurrence: entity.recurrence,
    agendaSource: entity.agendaSource,
    externalSource: entity.externalSource,
    externalId: entity.externalId,
    externalChangeKey: entity.externalChangeKey,
    externalICalUid: entity.externalICalUid,
    readOnly: entity.readOnly,
    sortOrder: entity.sortOrder,
    activeEditBy: entity.activeEditBy,
    fields,
    cellMetadata,
    assignees: entity.assignees,
  };
};

export const entitiesOptions = (key: EntitiesOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.sample(key),
      queryFn: async ({ signal }) => {
        const fieldMode = key.fieldMode ?? "visible";
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(key.workspaceId),
        });

        const response = await entitiesApi["query-window"].post(
          {
            filters: key.filters,
            sorts: key.sorts,
            ...(key.search?.trim() && { search: key.search.trim() }),
            excludedKinds: normalizeOptionalArray(key.excludedKinds),
            fieldMode,
            fieldIds:
              fieldMode === "visible"
                ? normalizeVisibleFieldIds(key.fieldIds).map((fieldId) =>
                    toSafeId<"property">(fieldId),
                  )
                : [],
            previewableForAi: key.previewableForAi ?? false,
            limit: key.pageSize ?? DEFAULT_ENTITY_VIEW_PAGE_SIZE,
          },
          { fetch: { signal } },
        );

        const { items: rawEntities, ...rest } = unwrapApiResponse(response);
        const entities: WorkspaceEntity[] = rawEntities.map(toWorkspaceEntity);

        return { ...rest, entities };
      },
    }),
    {
      // The kind of a sorted column decides the order.
      // Not refreshed by workspace: the matter only says which rows are asked for.
      // Not refreshed by signal: rows of one matter list none.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
        RESOURCE_TYPE.PROPERTY,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

export const entitiesWindowOptions = (key: EntitiesWindowOptionsInput) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: entitiesKeys.window(key),
      queryFn: async ({ signal, pageParam }) => {
        const fieldMode = key.fieldMode ?? "visible";
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(key.workspaceId),
        });

        const response = await entitiesApi["query-window"].post(
          {
            filters: key.filters,
            sorts: key.sorts,
            ...(key.search?.trim() && { search: key.search.trim() }),
            ...findRequestFields(key),
            limit: key.limit ?? DEFAULT_ENTITY_WINDOW_SIZE,
            excludedKinds: normalizeOptionalArray(key.excludedKinds),
            fieldMode,
            fieldIds:
              fieldMode === "visible"
                ? normalizeVisibleFieldIds(key.fieldIds).map((fieldId) =>
                    toSafeId<"property">(fieldId),
                  )
                : [],
            previewableForAi: key.previewableForAi ?? false,
            includeAssignees: key.includeAssignees ?? false,
            ...(pageParam !== undefined && { cursor: pageParam }),
          },
          { fetch: { signal } },
        );

        const { items: rawEntities, ...rest } = unwrapApiResponse(response);
        const entities: WorkspaceEntity[] = rawEntities.map(toWorkspaceEntity);

        return { ...rest, entities };
      },
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // The kind of a sorted column decides the order.
      // Not refreshed by workspace: the matter only says which rows are asked for.
      // Not refreshed by signal: rows of one matter list none.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
        RESOURCE_TYPE.PROPERTY,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

export const filesystemEntitiesOptions = (
  key: FilesystemEntitiesOptionsInput,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.filesystemTree(key),
      queryFn: async ({ signal }) => {
        const fieldMode = key.fieldMode ?? "visible";
        const entities: WorkspaceEntity[] = [];
        const ancestorLinksById = new Map<
          WorkspaceEntity["entityId"],
          Pick<WorkspaceEntity, "entityId" | "parentId">
        >();
        await visitCursorPages({
          getPage: async (cursor) => {
            const entitiesApi = api.entities({
              workspaceId: toSafeId<"workspace">(key.workspaceId),
            });

            const response = await entitiesApi["filesystem-tree"].post(
              {
                ...(cursor !== undefined && { cursor }),
                filters: key.filters,
                sorts: key.sorts,
                ...(key.search?.trim() && { search: key.search.trim() }),
                fieldMode,
                fieldIds:
                  fieldMode === "visible"
                    ? normalizeVisibleFieldIds(key.fieldIds).map((fieldId) =>
                        toSafeId<"property">(fieldId),
                      )
                    : [],
              },
              { fetch: { signal } },
            );

            return unwrapApiResponse(response);
          },
          visit: (data) => {
            pushEach(entities, data.items.map(toWorkspaceEntity));
            for (const link of data.ancestorLinks) {
              const entityId = toSafeId<"entity">(link.entityId);
              ancestorLinksById.set(entityId, {
                entityId,
                parentId:
                  link.parentId === null
                    ? null
                    : toSafeId<"entity">(link.parentId),
              });
            }
          },
        });

        // Parent links of ancestor folders a filter/search hid. Used only to
        // complete the ancestor chain for cross-matter copy/move dedup; never
        // rendered, so they stay out of selection and bulk actions.
        const ancestorLinks = [...ancestorLinksById.values()];
        const isFiltered =
          key.filters.length > 0 || Boolean(key.search?.trim());

        return { entities, ancestorLinks, isFiltered };
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // The kind of a sorted column decides the order.
      // Not refreshed by workspace: the matter only says which rows are asked for.
      // Not refreshed by signal: rows of one matter list none.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
        RESOURCE_TYPE.PROPERTY,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

export const kanbanGroupOptions = (key: KanbanGroupOptionsInput) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: entitiesKeys.kanbanGroup(key),
      queryFn: async ({ signal, pageParam }) => {
        const fieldMode = key.fieldMode ?? "visible";
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(key.workspaceId),
        });

        const response = await entitiesApi["kanban-group"].post(
          {
            filters: key.filters,
            sorts: key.sorts,
            ...findRequestFields(key),
            limit: key.limit ?? DEFAULT_ENTITY_WINDOW_SIZE,
            fieldMode,
            fieldIds:
              fieldMode === "visible"
                ? normalizeVisibleFieldIds(key.fieldIds).map((fieldId) =>
                    toSafeId<"property">(fieldId),
                  )
                : [],
            groupByPropertyId:
              key.groupByPropertyId === "_status" ||
              key.groupByPropertyId === "_kind"
                ? key.groupByPropertyId
                : toSafeId<"property">(key.groupByPropertyId),
            groupValue: key.groupValue,
            excludedKinds: normalizeOptionalArray(key.excludedKinds),
            ...(key.optionValues !== undefined && {
              optionValues: key.optionValues,
            }),
            ...(pageParam !== undefined && { cursor: pageParam }),
          },
          { fetch: { signal } },
        );

        const { items: rawEntities, ...rest } = unwrapApiResponse(response);
        const entities: WorkspaceEntity[] = rawEntities.map(toWorkspaceEntity);

        return { ...rest, entities };
      },
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      // The key carries the visible fieldIds, so showing/hiding a column changes
      // it and refetches. Keep the previous rows on screen during that refetch
      // (and on filter/sort/paging changes) instead of dropping every group to
      // skeleton: the rows already exist, only the column set changed. A new
      // find is the one change they do not survive, or they would render under
      // its counts and marks.
      placeholderData: (previousData, previousQuery) =>
        keepsRowsAcrossFind(previousQuery?.queryKey, key)
          ? previousData
          : undefined,
    }),
    {
      // The kind of a sorted column decides the order.
      // Not refreshed by workspace: the matter only says which rows are asked for.
      // Not refreshed by signal: rows of one matter list none.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
        RESOURCE_TYPE.PROPERTY,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

// Per-group entity counts in one query, so the grouped table can skip
// firing a row query for empty groups.
export const groupCountsOptions = (key: GroupCountsOptionsInput) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.groupCounts(key),
      queryFn: async ({ signal }) => {
        const entitiesApi = api.entities({
          workspaceId: toSafeId<"workspace">(key.workspaceId),
        });

        const response = await entitiesApi["group-counts"].post(
          {
            filters: key.filters,
            ...findRequestFields(key),
            groupByPropertyId:
              key.groupByPropertyId === "_status" ||
              key.groupByPropertyId === "_kind"
                ? key.groupByPropertyId
                : toSafeId<"property">(key.groupByPropertyId),
          },
          { fetch: { signal } },
        );

        return unwrapApiResponse(response).counts;
      },
    }),
    {
      // A select column's options are its groups.
      // Not refreshed by workspace: the matter only says which rows are asked for.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.PROPERTY,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
    },
  );

// Defers the key so useSuspenseInfiniteQuery keeps showing stale
// data instead of triggering the suspense boundary when filters or
// sorts change.
export const useEntitiesWindowOptions = (key: EntitiesWindowOptionsInput) =>
  entitiesWindowOptions(useDeferredValue(key));

export const useKanbanGroupOptions = (key: KanbanGroupOptionsInput) =>
  kanbanGroupOptions(useDeferredValue(key));

// Defers the key so useSuspenseQuery keeps showing stale
// data instead of triggering the suspense boundary when
// filters, sorts, or page change.
export const useEntitiesOptions = (key: EntitiesOptionsInput) =>
  entitiesOptions(useDeferredValue(key));

export const entityOptions = (workspaceId: string, entityId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.detail(workspaceId, entityId),
      retry: shouldRetryAPIRequest,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
      queryFn: async ({ signal }) => {
        const response = await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

type EntityDetailResponse = Awaited<
  ReturnType<NonNullable<ReturnType<typeof entityOptions>["queryFn"]>>
>;

export type EntityDocumentCitation = NonNullable<
  EntityDetailResponse["citations"]
>[number];

export type DocumentCitationsStatus = EntityDetailResponse["citationsStatus"];

export type DocumentCitationsRetry = EntityDetailResponse["citationsRetry"];

export const fetchEntityCitationsPage = async ({
  workspaceId,
  entityId,
  cursor,
  signal,
}: {
  workspaceId: string;
  entityId: string;
  cursor: string;
  signal?: AbortSignal;
}) => {
  const response = await api
    .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
    .entity({ entityId: toSafeId<"entity">(entityId) })
    .citations.get({
      query: { cursor },
      ...(signal === undefined ? {} : { fetch: { signal } }),
    });

  return unwrapApiResponse(response);
};

export const entitySummariesOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.summaries(workspaceId),
      queryFn: async ({ signal }) => {
        const summaries: { id: string; name: string | null }[] = [];
        await visitCursorPages({
          getPage: async (cursor) => {
            const response = await api
              .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
              .summaries.get({
                fetch: { signal },
                query: {
                  limit: DEFAULT_ENTITY_WINDOW_SIZE,
                  ...(cursor !== undefined && { cursor }),
                },
              });

            return unwrapApiResponse(response);
          },
          visit: (data) => {
            pushEach(
              summaries,
              data.items.map(({ id, name }) => ({ id, name })),
            );
          },
        });

        return summaries;
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export const entitySummariesCountOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.summariesCount(workspaceId),
      queryFn: async ({ signal }) => {
        const response = await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .summaries.count.get({ fetch: { signal }, query: {} });

        return unwrapApiResponse(response).totalCount;
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export type WorkspaceFolder = {
  entityId: string;
  name: string;
  parentId: string | null;
};

const fetchAllWorkspaceFolders = async ({
  signal,
  workspaceId,
}: {
  signal: AbortSignal;
  workspaceId: string;
}): Promise<WorkspaceFolder[]> => {
  const folders: WorkspaceFolder[] = [];
  await visitCursorPages({
    getPage: async (cursor) => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .folders.get({
          fetch: { signal },
          query: {
            limit: DEFAULT_ENTITY_WINDOW_SIZE,
            ...(cursor !== undefined && { cursor }),
          },
        });

      return unwrapApiResponse(response);
    },
    visit: (data) => {
      pushEach(
        folders,
        data.items.map((folder) => ({
          entityId: folder.id,
          name: folder.name,
          parentId: folder.parentId,
        })),
      );
    },
  });

  return folders;
};

// Fetches the complete folder hierarchy in bounded pages. The API
// response is paginated so large matters never return one giant
// organizer payload.
export const workspaceFoldersOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.folders(workspaceId),
      queryFn: async ({ signal }) =>
        await fetchAllWorkspaceFolders({ signal, workspaceId }),
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export type WorkspaceFile = {
  entityId: string;
  fieldId: string;
  name: string | null;
  parentId: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
};

const fetchAllWorkspaceFiles = async ({
  signal,
  workspaceId,
}: {
  signal: AbortSignal;
  workspaceId: string;
}): Promise<WorkspaceFile[]> => {
  const files: WorkspaceFile[] = [];
  await visitCursorPages({
    getPage: async (cursor) => {
      const response = await api
        .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .files.get({
          fetch: { signal },
          query: {
            limit: DEFAULT_ENTITY_WINDOW_SIZE,
            ...(cursor !== undefined && { cursor }),
          },
        });

      return unwrapApiResponse(response);
    },
    visit: (data) => {
      pushEach(
        files,
        data.items.map((file) => ({
          entityId: file.entityId,
          fieldId: file.fieldId,
          name: file.name,
          parentId: file.parentId,
          fileName: file.fileName,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
          uploadedAt: file.uploadedAt,
        })),
      );
    },
  });

  return files;
};

const FILE_SEARCH_PAGE_SIZE = 50;

type WorkspaceFileSearchKey = { workspaceId: string; search: string };

// One bounded page of the matter's files per request, filtered on the
// server, so a picker never walks the whole matter before showing anything.
// Under the files key, so whatever refreshes the file list refreshes it too.
export const workspaceFileSearchOptions = ({
  workspaceId,
  search,
}: WorkspaceFileSearchKey) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [...entitiesKeys.files(workspaceId), "search", search.trim()],
      queryFn: async ({ signal, pageParam }) => {
        const response = await api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .files.get({
            fetch: { signal },
            query: {
              limit: FILE_SEARCH_PAGE_SIZE,
              ...(search.trim() !== "" && { search: search.trim() }),
              ...(pageParam !== undefined && { cursor: pageParam }),
            },
          });
        return unwrapApiResponse(response);
      },
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    {
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

// Fetches every file-bearing entity in bounded pages, with just the
// columns the organizer needs. The organizer still operates across the
// whole matter, but no single request returns the whole file set.
export const workspaceFilesOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entitiesKeys.files(workspaceId),
      queryFn: async ({ signal }) =>
        await fetchAllWorkspaceFiles({ signal, workspaceId }),
    }),
    {
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );
