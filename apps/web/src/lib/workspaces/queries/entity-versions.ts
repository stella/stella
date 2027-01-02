import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { VERSION_PREDECESSOR_CHANGED_ERROR_CODE } from "@stll/api-contract/error";

import { api } from "@/lib/api";
import type { WebApiRoutes } from "@/lib/api-contract";
import { detached } from "@/lib/detached";
import {
  shouldRetryAPIRequest,
  toAPIError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { entitiesKeys } from "./entities";

type EntityVersionsKey = {
  workspaceId: string;
  entityId: string;
  filePropertyId?: string | undefined;
};

type EntityVersionsResponse = Awaited<
  ReturnType<
    ReturnType<ReturnType<typeof api.entities>["entity"]>["versions"]["get"]
  >
>;

type EntityVersionsResponseData = NonNullable<EntityVersionsResponse["data"]>;

type EntityVersionSourceKind =
  EntityVersionsResponseData["versions"][number]["sourceKind"];

export type EntityVersion = {
  id: string;
  versionNumber: number;
  stamp: string | null;
  label: string | null;
  description: string | null;
  diffWordsAdded: number | null;
  diffWordsRemoved: number | null;
  sourceKind: EntityVersionSourceKind;
  /** Where a file the member's browser downloaded for a chat came from. */
  browserDownload: EntityVersionsResponseData["versions"][number]["browserDownload"];
  importOrigin: EntityVersionsResponseData["versions"][number]["importOrigin"];
  /** What a saved comparison could not accept or reject in each version. */
  unresolvedTrackedChanges: EntityVersionsResponseData["versions"][number]["unresolvedTrackedChanges"];
  createdAt: string;
  author: { id: string; name: string; image: string | null } | null;
  file: {
    fieldId: string;
    propertyId: string;
    fileName: string;
    /** What the file was called on upload, where that differs. */
    uploadedFileName: string | null;
    mimeType: string;
    sizeBytes: number;
  } | null;
};

type EntityVersionsData = {
  versions: EntityVersion[];
  olderCursor: string | null;
  currentVersionId: string | null;
};

export const entityVersionsKeys = {
  all: ({ workspaceId, entityId, filePropertyId }: EntityVersionsKey) =>
    filePropertyId === undefined
      ? entitiesKeys.versions(workspaceId, entityId)
      : [...entitiesKeys.versions(workspaceId, entityId), { filePropertyId }],
};

const recoveryDraftsKeys = {
  /** Beside the document's versions, or under the whole matter. */
  of: (workspaceId: string, entityId: string | null) =>
    entityId === null
      ? entitiesKeys.all(workspaceId)
      : entitiesKeys.versions(workspaceId, entityId),
};

export type RecoveryDraft =
  WebApiRoutes["entities"][":workspaceId"]["entity"][":entityId"]["recovery-drafts"]["get"]["response"][200]["drafts"][number];

type RecoveryDraftsKey = {
  organizationId: string;
  userId: string;
  /** Decides whose drafts are listed, so a change of role lists them anew. */
  role: string;
  workspaceId: string;
  /** Null lists the matter's, those of deleted documents too. */
  entityId: string | null;
};

export const recoveryDraftsOptions = ({
  organizationId,
  userId,
  role,
  workspaceId,
  entityId,
}: RecoveryDraftsKey) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...recoveryDraftsKeys.of(workspaceId, entityId),
        "recovery-drafts",
        organizationId,
        userId,
        role,
      ],
      gcTime: 0,
      staleTime: 0,
      retry: false,
      initialPageParam: stringCursorSeed(),
      queryFn: async ({ pageParam, signal }) => {
        const matter = api.entities({ workspaceId });
        const query = pageParam === undefined ? {} : { cursor: pageParam };
        if (entityId === null) {
          return unwrapApiResponse(
            await matter["recovery-drafts"].get({
              query,
              fetch: { signal, cache: "no-store" },
            }),
          );
        }
        return unwrapApiResponse(
          await matter.entity({ entityId })["recovery-drafts"].get({
            query,
            fetch: { signal, cache: "no-store" },
          }),
        );
      },
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export const entityVersionsOptions = ({
  workspaceId,
  entityId,
  filePropertyId,
}: EntityVersionsKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: entityVersionsKeys.all({
        workspaceId,
        entityId,
        filePropertyId,
      }),
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }): Promise<EntityVersionsData> => {
        const response = await api
          .entities({ workspaceId })
          .entity({ entityId })
          .versions.get({
            ...(filePropertyId === undefined
              ? {}
              : {
                  query: {
                    filePropertyId: toSafeId<"property">(filePropertyId),
                  },
                }),
            fetch: { signal },
          });

        const data = unwrapApiResponse(response);
        return {
          versions: data.versions,
          olderCursor: data.olderCursor,
          currentVersionId: data.currentVersionId,
        };
      },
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

export type VersionChangesKey = {
  workspaceId: string;
  entityId: string;
  versionId: string;
  /** The version's own file. */
  fieldId: string;
  /** The version the changes are counted from; a deletion can move it. */
  previousVersionId: string;
};

/** The two files a comparison names, so the server never answers another. */
const comparedFiles = ({
  fieldId,
  previousVersionId,
}: Pick<VersionChangesKey, "fieldId" | "previousVersionId">) => ({
  fieldId: toSafeId<"field">(fieldId),
  previousVersionId: toSafeId<"entityVersion">(previousVersionId),
});

type RefreshMovedPredecessorOptions = {
  client: QueryClient;
  entityId: string;
  error: Parameters<typeof toAPIError>[0];
  workspaceId: string;
};

/** Another version stands before this one now: a colleague deleted the one the
 *  list still names. Starting the list over drops its older pages as well: an
 *  unchanged newest page would leave them as they were. */
const refreshMovedPredecessor = ({
  client,
  entityId,
  error,
  workspaceId,
}: RefreshMovedPredecessorOptions) => {
  if (toAPIError(error).code === VERSION_PREDECESSOR_CHANGED_ERROR_CODE) {
    detached(
      client.resetQueries({
        queryKey: entityVersionsKeys.all({ workspaceId, entityId }),
      }),
      "entity-versions.refresh-moved-predecessor",
    );
  }
};

/** What one version changed. Saved versions never change, so neither does this. */
export const versionChangesOptions = ({
  workspaceId,
  entityId,
  versionId,
  fieldId,
  previousVersionId,
}: VersionChangesKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        "entity-version-changes",
        workspaceId,
        entityId,
        versionId,
        fieldId,
        previousVersionId,
      ],
      staleTime: Number.POSITIVE_INFINITY,
      retry: shouldRetryAPIRequest,
      queryFn: async ({ client, signal }) => {
        const response = await api
          .entities({ workspaceId })
          .entity({ entityId })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .diff.get({
            query: comparedFiles({ fieldId, previousVersionId }),
            fetch: { signal },
          });
        if (response.error) {
          refreshMovedPredecessor({
            client,
            entityId,
            error: response.error,
            workspaceId,
          });
        }
        const { changes } = unwrapApiResponse(response);
        return { changes };
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY_VERSION],
      scope: { type: "workspace", workspaceId },
    },
  );

/** The changed paragraphs of one clause, read as somebody opens it. */
export const versionChangeSectionOptions = ({
  workspaceId,
  entityId,
  versionId,
  fieldId,
  previousVersionId,
  section,
}: VersionChangesKey & { section: number }) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        "entity-version-changes",
        workspaceId,
        entityId,
        versionId,
        fieldId,
        previousVersionId,
        section,
      ],
      staleTime: Number.POSITIVE_INFINITY,
      retry: shouldRetryAPIRequest,
      queryFn: async ({ client, signal }) => {
        const response = await api
          .entities({ workspaceId })
          .entity({ entityId })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .changes({ section })
          .get({
            query: comparedFiles({ fieldId, previousVersionId }),
            fetch: { signal },
          });
        if (response.error) {
          refreshMovedPredecessor({
            client,
            entityId,
            error: response.error,
            workspaceId,
          });
        }
        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY_VERSION],
      scope: { type: "workspace", workspaceId },
    },
  );

export const fetchOlderVersions = async ({
  workspaceId,
  entityId,
  before,
  filePropertyId,
}: EntityVersionsKey & { before: string }): Promise<EntityVersionsData> => {
  const response = await api
    .entities({ workspaceId })
    .entity({ entityId })
    .versions.get({
      query:
        filePropertyId === undefined
          ? { before }
          : { before, filePropertyId: toSafeId<"property">(filePropertyId) },
    });

  const data = unwrapApiResponse(response);

  return {
    versions: data.versions,
    olderCursor: data.olderCursor,
    currentVersionId: data.currentVersionId,
  };
};

// Resolve a single field's file metadata, for the document viewer to render a
// version whose field is outside the paginated newest page (switch to an old
// version, then reload). Kept off the versions cache key so it never refetches
// the page; fired only when the active field isn't already loaded.
export const fieldFileOptions = ({
  workspaceId,
  entityId,
  fieldId,
  enabled = true,
}: EntityVersionsKey & { fieldId: string; enabled?: boolean }) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...entityVersionsKeys.all({ workspaceId, entityId }),
        "field-file",
        fieldId,
      ],
      enabled,
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) => {
        const response = await api
          .entities({ workspaceId })
          .entity({ entityId })
          .field({ fieldId })
          .file.get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
    }),
    {
      // A deleted version takes its file with it.
      resources: [RESOURCE_TYPE.ENTITY_VERSION, RESOURCE_TYPE.FIELD],
      scope: { type: "workspace", workspaceId },
    },
  );

export const VERSION_CHANGE_QUERY_MAX_LENGTH = 200;

/** The changes that hold the words, in all the text the version changed. */
export const versionChangeSearchOptions = ({
  workspaceId,
  entityId,
  versionId,
  fieldId,
  previousVersionId,
  query,
}: VersionChangesKey & { query: string }) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        "entity-version-changes",
        workspaceId,
        entityId,
        versionId,
        fieldId,
        previousVersionId,
        "search",
        query,
      ],
      staleTime: Number.POSITIVE_INFINITY,
      retry: shouldRetryAPIRequest,
      queryFn: async ({ client, signal }) => {
        const response = await api
          .entities({ workspaceId })
          .entity({ entityId })
          .versions({ versionId: toSafeId<"entityVersion">(versionId) })
          .changes.get({
            query: { ...comparedFiles({ fieldId, previousVersionId }), query },
            fetch: { signal },
          });
        if (response.error) {
          refreshMovedPredecessor({
            client,
            entityId,
            error: response.error,
            workspaceId,
          });
        }
        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY_VERSION],
      scope: { type: "workspace", workspaceId },
    },
  );
