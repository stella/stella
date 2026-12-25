import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { api } from "@/lib/api";
import type { EntityKind, GlobalSearchResultType } from "@/lib/api-contract";
import { keysOf } from "@/lib/arrays";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import { toSafeId } from "@/lib/safe-id";
import { normalizeSearchQuery } from "@/lib/search.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const TIME_PRESET_DURATIONS_MS = {
  day: DAY_IN_MS,
  week: 7 * DAY_IN_MS,
  month: 30 * DAY_IN_MS,
  year: 365 * DAY_IN_MS,
} as const satisfies Record<string, number>;
export type TimePreset = keyof typeof TIME_PRESET_DURATIONS_MS;
export const TIME_PRESETS = keysOf(TIME_PRESET_DURATIONS_MS);

/**
 * Compute the ISO timestamp `now() - preset duration`. Callers should
 * resolve this once per logical search (when filters or the query
 * change) and reuse it across pagination, so the cutoff stays stable
 * for the duration of a `useInfiniteQuery` session.
 */
export const presetUpdatedFrom = (preset: TimePreset): string =>
  Temporal.Now.instant()
    .subtract({ milliseconds: TIME_PRESET_DURATIONS_MS[preset] })
    .toString({ fractionalSecondDigits: 3 });

export type SearchableFacet = "editor" | "workspace" | "mimeType";

export type SearchParams = {
  /** UI-owned gate derived from the raw query and explicit user filters. */
  enabled: boolean;
  organizationId: string;
  userId: string;
  query: string;
  workspaceIds: string[];
  types: GlobalSearchResultType[];
  kinds: EntityKind[];
  editedByUserIds: string[];
  mimeTypes: string[];
  updatedFrom?: string | undefined;
  updatedTo?: string | undefined;
  limit?: number | undefined;
};

type SearchEnablementParams = Pick<
  SearchParams,
  | "query"
  | "types"
  | "kinds"
  | "editedByUserIds"
  | "mimeTypes"
  | "updatedFrom"
  | "updatedTo"
> & { workspaceIds?: readonly string[] };

// Keep this aligned with `hasSearchQueryOrSelectiveFilter` in the API.
// A workspace is authorization/scope, not a selective enough filter to load
// every document in a matter when the dialog opens with an initial workspace.
export const hasSearchQueryOrSelectiveFilter = ({
  query,
  types,
  kinds,
  editedByUserIds,
  mimeTypes,
  updatedFrom,
  updatedTo,
}: SearchEnablementParams): boolean =>
  query.trim().length > 0 ||
  types.length > 0 ||
  kinds.length > 0 ||
  editedByUserIds.length > 0 ||
  mimeTypes.length > 0 ||
  updatedFrom !== undefined ||
  updatedTo !== undefined;

type SearchFacetParams = {
  organizationId: string;
  facet: SearchableFacet;
  search: string;
} & SearchParams;

type SearchOwner = Pick<SearchParams, "organizationId" | "userId">;

type RecentFilePreviewFieldParams = SearchOwner & {
  entityId: string;
  fileFieldId?: string | null | undefined;
  filePropertyId?: string | null | undefined;
  mimeType: string | null;
  workspaceId: string;
};

export type SearchAISummaryParams = {
  query: string;
  locale: string;
  originalQuery?: string | undefined;
  workspaceIds: string[];
  types: GlobalSearchResultType[];
  editedByUserIds: string[];
  mimeTypes: string[];
  updatedFrom?: string | undefined;
  updatedTo?: string | undefined;
  limit?: number | undefined;
};

// Query keys are reconstructed field-by-field (never spread) so extra
// properties on a caller-supplied params object cannot leak into the cache
// identity and trigger spurious refetches.
const searchKeys = {
  all: ["search"] as const,
  owner: (params: SearchOwner) =>
    [
      ...searchKeys.all,
      {
        organizationId: params.organizationId,
        userId: params.userId,
      },
    ] as const,
  query: (params: SearchParams) =>
    [
      ...searchKeys.owner(params),
      "query",
      {
        query: normalizeSearchQuery(params.query),
        workspaceIds: params.workspaceIds,
        types: params.types,
        kinds: params.kinds,
        editedByUserIds: params.editedByUserIds,
        mimeTypes: params.mimeTypes,
        updatedFrom: params.updatedFrom,
        updatedTo: params.updatedTo,
        limit: params.limit,
      },
    ] as const,
  aggregations: (params: SearchAggregationsParams) =>
    [
      ...searchKeys.owner(params),
      "aggregations",
      {
        query: normalizeSearchQuery(params.query),
        workspaceIds: params.workspaceIds,
        types: params.types,
        kinds: params.kinds,
        editedByUserIds: params.editedByUserIds,
        mimeTypes: params.mimeTypes,
        updatedFrom: params.updatedFrom,
        updatedTo: params.updatedTo,
      },
    ] as const,
  caseLawSection: (params: CaseLawSectionParams) =>
    [
      ...searchKeys.owner(params),
      "case-law-section",
      {
        query: normalizeSearchQuery(params.query),
        limit: params.limit,
      },
    ] as const,
  preview: ({
    organizationId,
    userId,
    query,
    excerpt,
    resultId,
    type,
    updatedAt,
  }: SearchPreviewParams) =>
    [
      ...searchKeys.owner({ organizationId, userId }),
      "preview",
      {
        query: normalizeSearchQuery(query),
        excerpt,
        resultId,
        type,
        updatedAt,
      },
    ] as const,
  recentFilePreviewField: (params: RecentFilePreviewFieldParams) =>
    [
      ...searchKeys.owner(params),
      "recent-file-preview-field",
      {
        entityId: params.entityId,
        fileFieldId: params.fileFieldId,
        filePropertyId: params.filePropertyId,
        mimeType: params.mimeType,
        workspaceId: params.workspaceId,
      },
    ] as const,
  facet: (params: SearchFacetParams) =>
    [
      ...searchKeys.owner(params),
      "facet",
      {
        organizationId: params.organizationId,
        facet: params.facet,
        search: params.search,
        query: params.query,
        workspaceIds: params.workspaceIds,
        types: params.types,
        kinds: params.kinds,
        editedByUserIds: params.editedByUserIds,
        mimeTypes: params.mimeTypes,
        updatedFrom: params.updatedFrom,
        updatedTo: params.updatedTo,
        limit: params.limit,
      },
    ] as const,
};

const belongsToSearchOwner = (
  queryKey: readonly unknown[] | undefined,
  owner: SearchOwner,
): boolean =>
  queryKey?.some(
    (part) =>
      typeof part === "object" &&
      part !== null &&
      "organizationId" in part &&
      part.organizationId === owner.organizationId &&
      "userId" in part &&
      part.userId === owner.userId,
  ) ?? false;

export type SearchAggregationsParams = Omit<SearchParams, "limit">;

export const searchInfiniteOptions = (params: SearchParams) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: searchKeys.query(params),
      queryFn: async ({ signal, pageParam }) =>
        await invokeAppOnlyWrite("search.hits.list", async () => {
          const query = normalizeSearchQuery(params.query);
          const response = await api.search.hits.post(
            {
              query,
              workspaceIds: params.workspaceIds.map((id) =>
                toSafeId<"workspace">(id),
              ),
              kinds: params.kinds,
              types: params.types,
              editedByUserIds: params.editedByUserIds,
              mimeTypes: params.mimeTypes,
              ...(params.updatedFrom
                ? { updatedFrom: params.updatedFrom }
                : {}),
              ...(params.updatedTo ? { updatedTo: params.updatedTo } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
            },
            { fetch: { signal } },
          );

          return unwrapApiResponse(response);
        }),
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      placeholderData: (previousData, previousQuery) =>
        belongsToSearchOwner(previousQuery?.queryKey, params)
          ? previousData
          : undefined,
      enabled: params.enabled,
    }),
    // The hits answer the question as it was asked; a save does not reorder
    // them under the reader.
    { type: "no-live-refresh" },
  );

export const searchAggregationsOptions = (params: SearchAggregationsParams) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: searchKeys.aggregations(params),
      queryFn: async ({ signal }) =>
        await invokeAppOnlyWrite("search.aggregations.list", async () => {
          const query = normalizeSearchQuery(params.query);
          const response = await api.search.aggregations.post(
            {
              query,
              workspaceIds: params.workspaceIds.map((id) =>
                toSafeId<"workspace">(id),
              ),
              kinds: params.kinds,
              types: params.types,
              editedByUserIds: params.editedByUserIds,
              mimeTypes: params.mimeTypes,
              ...(params.updatedFrom
                ? { updatedFrom: params.updatedFrom }
                : {}),
              ...(params.updatedTo ? { updatedTo: params.updatedTo } : {}),
            },
            { fetch: { signal } },
          );

          return unwrapApiResponse(response);
        }),
      enabled: params.enabled,
    }),
    // Counts what the hits beside it list.
    { type: "no-live-refresh" },
  );

export type CaseLawSectionParams = SearchOwner & {
  /** UI-owned gate: the query is typed and settled. */
  enabled: boolean;
  query: string;
  limit?: number | undefined;
};

/**
 * The palette's case-law section. The public corpus is answered by its own
 * search engine (per country, the organization's practised ones first), not by
 * the matter search above, so the matter filters do not apply to it.
 */
export const caseLawSectionInfiniteOptions = (params: CaseLawSectionParams) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: searchKeys.caseLawSection(params),
      // A read posted as a search body, like the matter search: the palette's
      // own surface, with no automation capability behind it.
      queryFn: async ({ signal, pageParam }) =>
        await invokeAppOnlyWrite("search.case-law-section.list", async () =>
          unwrapApiResponse(
            await api.search["case-law"].post(
              {
                query: normalizeSearchQuery(params.query),
                ...(pageParam ? { cursor: pageParam } : {}),
                ...(params.limit !== undefined ? { limit: params.limit } : {}),
              },
              { fetch: { signal } },
            ),
          ),
        ),
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      placeholderData: (previousData, previousQuery) =>
        belongsToSearchOwner(previousQuery?.queryKey, params)
          ? previousData
          : undefined,
      enabled: params.enabled,
    }),
    {
      // The organization's practice jurisdictions decide which countries are
      // searched; the decisions themselves are public.
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: {
        type: "organization",
        organizationId: params.organizationId,
        userId: params.userId,
      },
    },
  );

type SearchPreviewParams = {
  organizationId: string;
  userId: string;
  query: string;
  excerpt?: string | undefined;
  resultId: string;
  type: GlobalSearchResultType;
  updatedAt: string;
};

/**
 * How long a preview body (or the recent-file identity that authorizes one)
 * is reused before the server re-checks access. Long enough to absorb a
 * hover burst between hits within one dialog session; short enough that an
 * access revocation stops showing already-fetched preview content within
 * seconds, not minutes.
 */
export const SEARCH_PREVIEW_ACCESS_RECHECK_MS = 30_000;

export const searchPreviewOptions = ({
  organizationId,
  userId,
  query,
  excerpt,
  resultId,
  type,
  updatedAt,
}: SearchPreviewParams) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: searchKeys.preview({
        organizationId,
        userId,
        query,
        excerpt,
        resultId,
        type,
        updatedAt,
      }),
      queryFn: async ({ signal }) => {
        const response = await api.search.preview.post(
          {
            query: normalizeSearchQuery(query),
            ...(excerpt === undefined ? {} : { excerpt }),
            resultId,
            type,
          },
          { fetch: { signal } },
        );

        return unwrapApiResponse(response);
      },
      // The key is content-addressed (query + resultId + updatedAt), so a
      // cached preview can never show stale content for a changed document —
      // a change rotates `updatedAt` into a new key. Caching only defers the
      // access re-check, bounded by the shared window below, so hovering back
      // to an already-previewed hit is a cache hit instead of a refetch.
      staleTime: SEARCH_PREVIEW_ACCESS_RECHECK_MS,
    }),
    {
      // The text of whichever kind of record the hit names.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.CHAT_THREAD,
        RESOURCE_TYPE.CHAT_MESSAGE,
        RESOURCE_TYPE.CASE_LAW_DECISION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );

type RecentFilePreviewCandidate = {
  content: { mimeType?: string | null | undefined; type: string };
  id: string;
  propertyId: string;
};

type ResolveRecentFilePreviewFieldIdOptions = Pick<
  RecentFilePreviewFieldParams,
  "fileFieldId" | "filePropertyId" | "mimeType"
> & {
  fields: readonly RecentFilePreviewCandidate[];
};

export const resolveRecentFilePreviewFieldId = ({
  fields,
  fileFieldId,
  filePropertyId,
  mimeType,
}: ResolveRecentFilePreviewFieldIdOptions): string | null => {
  const isFile = ({ content }: RecentFilePreviewCandidate) =>
    content.type === "file";
  const exactField = fileFieldId
    ? fields.find(
        (candidate) => candidate.id === fileFieldId && isFile(candidate),
      )
    : undefined;
  if (exactField) {
    return exactField.id;
  }
  const replacementField = filePropertyId
    ? fields.find(
        (candidate) =>
          candidate.propertyId === filePropertyId && isFile(candidate),
      )
    : undefined;
  if (replacementField) {
    return replacementField.id;
  }
  if (fileFieldId || filePropertyId) {
    return null;
  }
  return (
    fields.find(
      (candidate) =>
        isFile(candidate) &&
        (mimeType === null || candidate.content.mimeType === mimeType),
    )?.id ?? null
  );
};

/**
 * Reauthorizes a recent file against the entity's current version. Exact field
 * identity wins; a stable property id follows replacement revisions; the MIME
 * fallback remains only for legacy recent entries without either identifier.
 */
export const recentFilePreviewFieldOptions = (
  params: RecentFilePreviewFieldParams,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: searchKeys.recentFilePreviewField(params),
      // This query IS the access re-check for a recent file, so it must re-run
      // for a fresh dialog session — but within one session it should not
      // refire on every hover between recents.
      staleTime: SEARCH_PREVIEW_ACCESS_RECHECK_MS,
      queryFn: async ({ signal }) => {
        const response = await api
          .entities({ workspaceId: toSafeId<"workspace">(params.workspaceId) })
          .entity({ entityId: toSafeId<"entity">(params.entityId) })
          .get({ fetch: { signal } });
        const entity = unwrapApiResponse(response);
        return resolveRecentFilePreviewFieldId({
          fields: entity.fields,
          fileFieldId: params.fileFieldId,
          filePropertyId: params.filePropertyId,
          mimeType: params.mimeType,
        });
      },
    }),
    {
      // The document's current file, while the reader may open it.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId: params.workspaceId },
    },
  );

export const searchFacetOptions = (params: SearchFacetParams) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: searchKeys.facet(params),
      queryFn: async ({ signal }) => {
        const response = await api.search.facets.post(
          {
            facet: params.facet,
            search: params.search,
            query: params.query,
            workspaceIds: params.workspaceIds.map((id) =>
              toSafeId<"workspace">(id),
            ),
            types: params.types,
            kinds: params.kinds,
            editedByUserIds: params.editedByUserIds,
            mimeTypes: params.mimeTypes,
            ...(params.updatedFrom ? { updatedFrom: params.updatedFrom } : {}),
            ...(params.updatedTo ? { updatedTo: params.updatedTo } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
          },
          { fetch: { signal } },
        );

        return unwrapApiResponse(response);
      },
      enabled: params.enabled,
      placeholderData: (previousData, previousQuery) =>
        belongsToSearchOwner(previousQuery?.queryKey, params)
          ? previousData
          : undefined,
    }),
    // Counts what the hits beside it list.
    { type: "no-live-refresh" },
  );
