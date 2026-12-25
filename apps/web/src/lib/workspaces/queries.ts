import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { WORKSPACES_PER_ORGANIZATION_MAX } from "@stll/api-contract/limits";
import { RESOURCE_TYPE } from "@stll/api-contract/resource-ref";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { stringCursorSeed } from "@/lib/infinite-query";
import {
  fetchWorkspaceNavigationPage,
  WORKSPACE_NAVIGATION_STATUS_SCOPE,
} from "@/lib/memory-api";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import type { MatterListStatus } from "@/lib/workspaces/archived-matters.logic";
import {
  type MatterActivityFilters,
  toMatterActivityQuery,
  type WorkspaceActivityKey,
  type WorkspaceNavigationCaller,
  workspacesKeys,
} from "@/lib/workspaces/queries.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { rememberTimeBillingAccess } from "@/lib/workspaces/time-billing-access-memory";

export {
  DEFAULT_MATTER_ACTIVITY_FILTERS,
  MATTER_ACTIVITY_ACTIONS,
  MATTER_ACTIVITY_CATEGORIES,
  type MatterActivityAction,
  type MatterActivityCategory,
  type MatterActivityFilters,
  workspacesKeys,
} from "@/lib/workspaces/queries.logic";

type WorkspaceActivityOptions = {
  activeOrganizationId: string;
  key: WorkspaceActivityKey;
};

const WORKSPACE_ACTIVITY_PAGE_SIZE = 3;
const MATTER_ACTIVITY_PAGE_SIZE = 15;
const MATTER_ACTIVITY_ACTOR_PAGE_SIZE = 50;

type ReadOverviewActivityOptions = {
  cursor?: string;
  filters: MatterActivityFilters;
  limit?: number;
  signal?: AbortSignal;
  workspaceId: string;
};

const readOverviewActivity = async ({
  cursor,
  filters,
  limit = MATTER_ACTIVITY_PAGE_SIZE,
  signal,
  workspaceId,
}: ReadOverviewActivityOptions) => {
  const response = await api.workspaces({ workspaceId }).overview.activity.get({
    ...(signal ? { fetch: { signal } } : {}),
    query: {
      ...toMatterActivityQuery(filters),
      limit,
      ...(cursor ? { cursor } : {}),
    },
  });
  return unwrapApiResponse(response);
};

export type MatterActivityItem = Awaited<
  ReturnType<typeof readOverviewActivity>
>["items"][number];

export const exportOverviewActivity = async ({
  filters,
  format,
  signal,
  workspaceId,
}: {
  filters: MatterActivityFilters;
  format: "csv" | "json";
  signal?: AbortSignal;
  workspaceId: string;
}) => {
  const response = await api
    .workspaces({ workspaceId })
    .overview.activity.export.get({
      ...(signal ? { fetch: { signal } } : {}),
      query: {
        ...toMatterActivityQuery(filters),
        format,
      },
    });
  return unwrapApiResponse(response);
};

const readOverviewActivityActors = async ({
  cursor,
  search,
  signal,
  workspaceId,
}: {
  cursor?: string;
  search: string;
  signal: AbortSignal;
  workspaceId: string;
}) => {
  const response = await api
    .workspaces({ workspaceId })
    .overview.activity.actors.get({
      fetch: { signal },
      query: {
        limit: MATTER_ACTIVITY_ACTOR_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
        ...(search === "" ? {} : { search }),
      },
    });
  return unwrapApiResponse(response);
};

export type MatterActivityActor = Awaited<
  ReturnType<typeof readOverviewActivityActors>
>["items"][number];

const getInitialMatterActivityActorCursor = (): string | undefined => undefined;

export const overviewActivityActorsOptions = ({
  organizationId,
  search,
  workspaceId,
}: {
  organizationId: string;
  search: string;
  workspaceId: string;
}) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...workspacesKeys.overviewActivityAll(workspaceId),
        "actors",
        search,
      ],
      queryFn: async ({ pageParam, signal }) =>
        await readOverviewActivityActors({
          ...(pageParam ? { cursor: pageParam } : {}),
          search,
          signal,
          workspaceId,
        }),
      initialPageParam: getInitialMatterActivityActorCursor(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    }),
    // Whatever writes a row or a name it shows. Members change through the
    // organization, and so do the names of contacts and colleagues.
    {
      resources: [
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.USER_FILE,
        RESOURCE_TYPE.WORKSPACE,
      ],
      scope: { type: "workspace", workspaceId },
      organizationReads: {
        organizationId,
        resources: [
          RESOURCE_TYPE.CONTACT,
          RESOURCE_TYPE.USER,
          RESOURCE_TYPE.WORKSPACE,
        ],
      },
    },
  );

const getInitialWorkspaceActivityCursor = (): string | undefined => undefined;

const readWorkspaces = async (
  signal?: AbortSignal,
  status: MatterListStatus = WORKSPACE_STATUS.active,
) => {
  const response = await api.workspaces.get({
    query: { status },
    ...(signal ? { fetch: { signal } } : {}),
  });

  return unwrapApiResponse(response);
};

export type WorkspacesData = Awaited<ReturnType<typeof readWorkspaces>>;

export const workspacesOptions = (activeOrganizationId: string) =>
  ({
    ...workspacesRouteOptions(activeOrganizationId),
    staleTime: 0,
    refetchOnMount: "always",
  }) as const;

export const workspacesRouteOptions = (
  activeOrganizationId: string,
  status: MatterListStatus = WORKSPACE_STATUS.active,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey:
        status === WORKSPACE_STATUS.active
          ? workspacesKeys.list(activeOrganizationId)
          : [...workspacesKeys.list(activeOrganizationId), status],
      queryFn: async ({ signal }) => await readWorkspaces(signal, status),
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.USER,
        // A matter lists its people while they are members.
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: { type: "organization", organizationId: activeOrganizationId },
    },
  );

export const workspacesNavigationOptions = (
  caller: WorkspaceNavigationCaller,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspacesKeys.navigation(caller),
      queryFn: async ({ signal }) => {
        const page = await fetchWorkspaceNavigationPage({
          signal,
          statusScope: WORKSPACE_NAVIGATION_STATUS_SCOPE.ACTIVE,
        });

        rememberTimeBillingAccess(
          caller.organizationId,
          page.features.timeBilling,
        );
        return { workspaces: page.workspaces, features: page.features };
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // A matter carries its client's name, and the page also names the
      // features the member turned on.
      // Not refreshed by workspace_view: a view decides only which one a matter opens in.
      resources: [
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.USER,
      ],
      scope: { type: "organization", organizationId: caller.organizationId },
    },
  );

/** Every matter the reader may open, the archived ones among them. */
export const workspacesWithArchivedOptions = (
  caller: WorkspaceNavigationCaller,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspacesKeys.navigationWithArchived(caller),
      queryFn: async ({ signal }) => {
        const { workspaces } = await fetchWorkspaceNavigationPage({
          limit: WORKSPACES_PER_ORGANIZATION_MAX,
          signal,
          statusScope: WORKSPACE_NAVIGATION_STATUS_SCOPE.ACTIVE_AND_ARCHIVED,
        });
        return { workspaces };
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // A matter carries its client's name.
      // Not refreshed by workspace_view: a view decides only which one a matter opens in.
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.CONTACT],
      scope: { type: "organization", organizationId: caller.organizationId },
    },
  );

export const workspaceOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspacesKeys.byId(workspaceId),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({ workspaceId })
          .get({ fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // How many versions carry its reference decides whether a new
      // reference asks first.
      resources: [
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.ENTITY_VERSION,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );

export const workspaceActivityOptions = ({
  activeOrganizationId,
  key,
}: WorkspaceActivityOptions) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: workspacesKeys.activity(activeOrganizationId, key),
      queryFn: async ({ pageParam, signal }) => {
        const query =
          pageParam === undefined
            ? { limit: WORKSPACE_ACTIVITY_PAGE_SIZE }
            : { cursor: pageParam, limit: WORKSPACE_ACTIVITY_PAGE_SIZE };
        const response = await api
          .workspaces({ workspaceId: key.workspaceId })
          .activity.get({
            fetch: { signal },
            query,
          });

        return unwrapApiResponse(response);
      },
      initialPageParam: getInitialWorkspaceActivityCursor(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.CHAT_THREAD,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
      organizationReads: {
        organizationId: activeOrganizationId,
        resources: [RESOURCE_TYPE.CHAT_THREAD],
      },
    },
  );

export const invalidateWorkspaceActivity = async (
  queryClient: QueryClient,
  workspaceId: string,
) =>
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: workspacesKeys.activityAll(workspaceId),
    }),
    queryClient.invalidateQueries({
      queryKey: workspacesKeys.overviewActivityAll(workspaceId),
    }),
  ]);

export const overviewOptions = ({
  workspaceId,
  organizationId,
}: {
  workspaceId: string;
  organizationId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: workspacesKeys.overview(workspaceId),
      queryFn: async ({ signal }) => {
        const response = await api
          .workspaces({ workspaceId })
          .overview.get({ query: {}, fetch: { signal } });

        return unwrapApiResponse(response);
      },
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // A recent document shows its current version's file.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
      ],
      scope: { type: "workspace", workspaceId },
      organizationReads: {
        organizationId,
        resources: [RESOURCE_TYPE.USER],
      },
    },
  );

export const overviewActivityOptions = ({
  viewer,
  filters,
  workspaceId,
}: {
  viewer: { userId: string; organizationId: string };
  filters: MatterActivityFilters;
  workspaceId: string;
}) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...workspacesKeys.overviewActivity(
          viewer.organizationId,
          workspaceId,
          filters,
        ),
        viewer.userId,
      ],
      queryFn: async ({ pageParam, signal }) =>
        await readOverviewActivity({
          ...(pageParam ? { cursor: pageParam } : {}),
          filters,
          signal,
          workspaceId,
        }),
      initialPageParam: stringCursorSeed(),
      getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
      staleTime: ROUTE_QUERY_STALE_TIME_MS,
    }),
    // Whatever writes a row or a name it shows. Members change through the
    // organization, and so do the names of contacts and colleagues.
    {
      resources: [
        RESOURCE_TYPE.CONTACT,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.ENTITY_VERSION,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.FLOW_RUN,
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.USER_FILE,
        RESOURCE_TYPE.WORKSPACE,
      ],
      scope: { type: "workspace", workspaceId },
      organizationReads: {
        organizationId: viewer.organizationId,
        resources: [
          RESOURCE_TYPE.CONTACT,
          RESOURCE_TYPE.USER,
          RESOURCE_TYPE.WORKSPACE,
        ],
      },
    },
  );
