import {
  infiniteQueryOptions,
  type QueryClient,
  queryOptions,
} from "@tanstack/react-query";
import { Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  SHAREPOINT_ORGANIZATION_ACCESS,
  SHAREPOINT_ROOT_ITEM_ID,
} from "@stll/api-contract/sharepoint";

import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { stringCursorSeed } from "@/lib/infinite-query";
import { prefetchRouteQuery } from "@/lib/react-query";
import { entityReadKey } from "@/lib/workspaces/queries/entity-keys.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  SHAREPOINT_ACCESS,
  type SharepointAccess,
  sharepointAccessFromRefusal,
} from "./sharepoint-access.logic";

/** The member whose delegated Microsoft grant answers every read here. */
export type SharepointViewer = { organizationId: string; userId: string };

// Every read is answered with the signed-in member's own Microsoft grant, so
// each key names that member.
export const sharepointKeys = {
  root: () => ["sharepoint"] as const,
  viewer: ({ organizationId, userId }: SharepointViewer) =>
    [...sharepointKeys.root(), organizationId, userId] as const,
  connection: ({ organizationId, userId }: SharepointViewer) =>
    [
      ...sharepointKeys.viewer({ organizationId, userId }),
      "connection",
    ] as const,
  browse: ({ organizationId, userId }: SharepointViewer) =>
    [...sharepointKeys.viewer({ organizationId, userId }), "browse"] as const,
};

/** A document in a matter, as the link API names it. */
export type SharepointDocumentRef = { workspaceId: string; entityId: string };

type ReadConnectionFn = typeof api.sharepoint.connection.get;

export type SharepointConnection = NonNullable<
  NonNullable<Awaited<ReturnType<ReadConnectionFn>>["data"]>["connection"]
>;

/** Whether SharePoint is offered, allowed, and connected for this member. */
export const sharepointAccessOptions = ({
  organizationId,
  userId,
  staleTime,
}: SharepointViewer & { staleTime?: number }) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: sharepointKeys.connection({ organizationId, userId }),
      ...(staleTime === undefined ? {} : { staleTime }),
      queryFn: async ({ signal }): Promise<SharepointAccess> => {
        const response = await api.sharepoint.connection.get({
          fetch: { signal },
        });
        if (response.error) {
          const failure = toAPIError(response.error);
          const gate = sharepointAccessFromRefusal({
            status: failure.status,
            transport: failure.transportKind !== undefined,
          });
          return gate ?? readQueryResult(Result.err(failure));
        }
        // The API still refuses with 403 here. Tabs stay open across releases,
        // so the web reads the named state before the API answers with it.
        if (
          "type" in response.data &&
          response.data.type === SHAREPOINT_ORGANIZATION_ACCESS.disabled
        ) {
          return { type: SHAREPOINT_ACCESS.disabled };
        }
        return {
          type: SHAREPOINT_ACCESS.enabled,
          connection: response.data.connection,
          enabledCapabilities: response.data.enabledCapabilities,
          sync: response.data.sync,
          accessPolicy: response.data.accessPolicy,
        };
      },
    }),
    // The gate follows the organization's SharePoint settings; the member's
    // own connection changes only through their own connect and disconnect.
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

/**
 * Warms the gate while a settings page loads, so its SharePoint section
 * renders with the page instead of after it. A failure only loses the warmup.
 */
export const prefetchSharepointAccess = ({
  queryClient,
  viewer: { organizationId, userId },
  routeTemplate,
}: {
  queryClient: QueryClient;
  viewer: SharepointViewer;
  routeTemplate: string;
}) =>
  detached(
    prefetchRouteQuery(
      queryClient,
      sharepointAccessOptions({ organizationId, userId }),
      (error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "prefetchSharepointAccess:failure",
          scope: { type: "request", method: "GET", routeTemplate },
        });
      },
    ),
    "sharepoint.prefetch-access",
  );

/**
 * How long a listing serves from cache, so going back up the breadcrumb does
 * not ask Microsoft for a folder the picker just showed.
 */
const SHAREPOINT_BROWSE_STALE_TIME_MS = 60_000;

type PageRequest = { cursor: string | undefined; signal: AbortSignal };

const cursorQuery = (cursor: string | undefined) =>
  cursor === undefined ? {} : { cursor };

const fetchSitesPage = async ({
  search,
  cursor,
  signal,
}: PageRequest & { search: string }) =>
  unwrapApiResponse(
    await api.sharepoint.sites.get({
      query: {
        ...(search.length === 0 ? {} : { search }),
        ...cursorQuery(cursor),
      },
      fetch: { signal },
    }),
  );

// Every listing follows the organization's SharePoint settings.

/** Followed sites, or the sites a search finds. */
export const sharepointSitesOptions = (
  { organizationId, userId }: SharepointViewer,
  search: string,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...sharepointKeys.browse({ organizationId, userId }),
        "sites",
        { search },
      ],
      initialPageParam: stringCursorSeed(),
      staleTime: SHAREPOINT_BROWSE_STALE_TIME_MS,
      queryFn: async ({ pageParam, signal }) =>
        await fetchSitesPage({ search, cursor: pageParam, signal }),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

const fetchDrivesPage = async ({
  siteId,
  cursor,
  signal,
}: PageRequest & { siteId: string | null }) =>
  unwrapApiResponse(
    await api.sharepoint.drives.get({
      query: {
        ...(siteId === null ? {} : { siteId }),
        ...cursorQuery(cursor),
      },
      fetch: { signal },
    }),
  );

/** A site's document libraries, or the member's own OneDrive when `siteId` is null. */
export const sharepointDrivesOptions = (
  { organizationId, userId }: SharepointViewer,
  siteId: string | null,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...sharepointKeys.browse({ organizationId, userId }),
        "drives",
        { siteId },
      ],
      initialPageParam: stringCursorSeed(),
      staleTime: SHAREPOINT_BROWSE_STALE_TIME_MS,
      queryFn: async ({ pageParam, signal }) =>
        await fetchDrivesPage({ siteId, cursor: pageParam, signal }),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

type FolderLocation = {
  driveId: string;
  /** A folder's item id; `null` is the drive's top level. */
  folderId: string | null;
};

const fetchChildrenPage = async ({
  driveId,
  folderId,
  cursor,
  signal,
}: PageRequest & FolderLocation) =>
  unwrapApiResponse(
    await api.sharepoint
      .drives({ driveId })
      .items({ itemId: folderId ?? SHAREPOINT_ROOT_ITEM_ID })
      .children.get({ query: cursorQuery(cursor), fetch: { signal } }),
  );

/** One file, folder or other item listed inside a folder. */
export type SharepointChildItem = Awaited<
  ReturnType<typeof fetchChildrenPage>
>["items"][number];

/** The files and folders directly inside one folder of a drive. */
export const sharepointChildrenOptions = (
  { organizationId, userId }: SharepointViewer,
  { driveId, folderId }: FolderLocation,
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...sharepointKeys.browse({ organizationId, userId }),
        "children",
        { driveId, folderId },
      ],
      initialPageParam: stringCursorSeed(),
      staleTime: SHAREPOINT_BROWSE_STALE_TIME_MS,
      queryFn: async ({ pageParam, signal }) =>
        await fetchChildrenPage({
          driveId,
          folderId,
          cursor: pageParam,
          signal,
        }),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.ORGANIZATION],
      scope: { type: "organization", organizationId, userId },
    },
  );

type ReadLinkFn = ReturnType<ReturnType<typeof api.sharepoint.links>>["get"];

export type SharepointLink = NonNullable<
  NonNullable<Awaited<ReturnType<ReadLinkFn>>["data"]>["link"]
>;

export const SHAREPOINT_LINK_READ = {
  linked: "linked",
  notLinked: "not-linked",
} as const;

/** A document's link to its SharePoint or OneDrive file, if it has one. */
export type SharepointLinkRead =
  | { type: typeof SHAREPOINT_LINK_READ.linked; link: SharepointLink }
  | { type: typeof SHAREPOINT_LINK_READ.notLinked };

export const sharepointLinkOptions = ({
  workspaceId,
  entityId,
}: SharepointDocumentRef) =>
  resourceQueryOptions(
    queryOptions({
      // The link is the document's own data, the same for every member who can
      // read it: it is read again whenever the document changes.
      queryKey: entityReadKey(workspaceId, entityId, "sharepoint-link"),
      queryFn: async ({ signal }): Promise<SharepointLinkRead> => {
        const response = await api.sharepoint
          .links({ workspaceId })({ entityId })
          .get({ fetch: { signal } });
        const { link } = unwrapApiResponse(response);
        return link === null
          ? { type: SHAREPOINT_LINK_READ.notLinked }
          : { type: SHAREPOINT_LINK_READ.linked, link };
      },
    }),
    {
      // Not refreshed by organization: its settings only decide whether the link may be read.
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

type ReadConflictsFn = ReturnType<
  ReturnType<typeof api.sharepoint.conflicts>
>["get"];

export type SharepointSyncConflict = NonNullable<
  Awaited<ReturnType<ReadConflictsFn>>["data"]
>["conflicts"][number];

/**
 * A linked document's newest open sync conflicts. The first page is enough:
 * each decision reads the list again, so older conflicts follow as these are
 * decided.
 */
export const sharepointConflictsOptions = ({
  workspaceId,
  entityId,
}: SharepointDocumentRef) =>
  resourceQueryOptions(
    queryOptions({
      // Conflicts are the document's own data, read again with it.
      queryKey: entityReadKey(workspaceId, entityId, "sharepoint-conflicts"),
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.sharepoint
            .conflicts({ workspaceId })({ entityId })
            .get({ fetch: { signal } }),
        ).conflicts,
    }),
    {
      // Not refreshed by organization: its settings only decide whether the conflicts may be read.
      // Not refreshed by entity_version: a new or deleted version is announced for its document.
      // Not refreshed by field: a version's file comes and goes with the version.
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

/**
 * Everyone besides the viewer who can open a matter, read when a member is
 * asked to confirm who will read files brought in from SharePoint.
 */
export const sharepointMatterReadersOptions = ({
  viewer: { organizationId, userId },
  workspaceId,
}: {
  viewer: SharepointViewer;
  workspaceId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...sharepointKeys.viewer({ organizationId, userId }),
        "readers",
        workspaceId,
      ],
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api.sharepoint
            .readers({ workspaceId })
            .get({ fetch: { signal } }),
        ),
      // Asked each time the confirmation opens: assignments change at any time.
      staleTime: 0,
    }),
    // The matter's visibility and assignments decide who is listed; the
    // organization's members, their names and its policy fill the answer.
    {
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId },
      organizationReads: {
        organizationId,
        resources: [
          RESOURCE_TYPE.ORGANIZATION,
          RESOURCE_TYPE.USER,
          RESOURCE_TYPE.WORKSPACE,
        ],
      },
    },
  );
