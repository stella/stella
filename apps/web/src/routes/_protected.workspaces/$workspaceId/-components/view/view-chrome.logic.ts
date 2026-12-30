import type { QueryClient } from "@tanstack/react-query";

import { newestCachedData } from "@/components/pending-cache-reads.logic";
import {
  cachedCallerFeatureEnabled,
  cachedRoleGrants,
} from "@/lib/organization/cached-permissions.logic";
import type { WorkspaceView } from "@/lib/types";
import {
  type CachedWorkspaceView,
  selectAvailableWorkspaceView,
  selectAvailableWorkspaceViews,
  viewsRootKey,
} from "@/lib/workspaces/queries/views.logic";
import { switcherViews } from "@/lib/workspaces/view-layout";

/**
 * Overview, AVT and correspondence do not show the matter's entities through
 * filters, sorts and columns, so the toolbar that edits those has nothing to
 * act on.
 */
export const hasViewToolbar = (view: WorkspaceView): boolean =>
  view.layout.type !== "overview" &&
  view.layout.type !== "avt" &&
  view.layout.type !== "correspondence";

export type CachedViewChrome = {
  activeView: WorkspaceView;
  /** The views the switcher shows, in its order. */
  views: readonly WorkspaceView[];
  canCreateView: boolean;
  /** Whether the active tab carries an action menu. */
  hasViewActions: boolean;
};

type CachedViewChromeInput = {
  workspaceId: string;
  viewId: string;
};

/** The matter's views as the cache holds them, or `undefined`. */
const cachedWorkspaceViews = (
  queryClient: QueryClient,
  workspaceId: string,
): CachedWorkspaceView[] | undefined =>
  newestCachedData(
    queryClient,
    queryClient.getQueriesData<CachedWorkspaceView[]>({
      queryKey: viewsRootKey(workspaceId),
    }),
  );

/** Tells a pending view when the matter's views arrive after it was drawn. */
export const watchCachedViews = (
  queryClient: QueryClient | null,
  onChange: () => void,
): (() => void) =>
  queryClient?.getQueryCache().subscribe(onChange) ?? (() => undefined);

export const hasCachedViews = (
  queryClient: QueryClient | null,
  workspaceId: string | undefined,
): boolean =>
  queryClient !== null &&
  workspaceId !== undefined &&
  cachedWorkspaceViews(queryClient, workspaceId) !== undefined;

const cachedAvtEnabled = (queryClient: QueryClient): boolean =>
  cachedCallerFeatureEnabled(queryClient, "verification");

/**
 * What the view tabs row shows before the route's data has loaded, read from
 * what the cache already holds: the views (a matter opened before), the role
 * and the organization's features. Nothing is fetched; without cached views
 * there is no row to draw yet, and a role or feature not in the cache counts
 * as not granted, as the loaded switcher counts it while they load. It reads
 * every one of them by key, so a loading view that calls it loads no query.
 */
export const cachedViewChrome = (
  queryClient: QueryClient,
  input: CachedViewChromeInput,
): CachedViewChrome | null => {
  const cachedViews = cachedWorkspaceViews(queryClient, input.workspaceId);
  const activeView =
    cachedViews === undefined
      ? undefined
      : selectAvailableWorkspaceView(cachedViews, input.viewId);
  if (cachedViews === undefined || activeView === undefined) {
    return null;
  }

  const granted = (permission: "create" | "update" | "delete") =>
    cachedRoleGrants(queryClient, { view: [permission] });
  const canCreateView = granted("create");

  return {
    activeView,
    views: switcherViews(
      selectAvailableWorkspaceViews(cachedViews),
      cachedAvtEnabled(queryClient),
    ),
    canCreateView,
    hasViewActions: canCreateView || granted("update") || granted("delete"),
  };
};
