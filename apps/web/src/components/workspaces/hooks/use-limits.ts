import { useQuery } from "@tanstack/react-query";

import { PROPERTIES_PER_WORKSPACE_MAX } from "@stll/api-contract";

import { isEntitiesCountAtLimit } from "@/components/workspaces/hooks/use-limits.logic";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { entitySummariesCountOptions } from "@/lib/workspaces/queries/entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";

// The caps are static product constants shared with the API through
// @stll/api-contract, so only the current count is fetched.
//
// These hooks are consumed inside menus and other chrome surfaces, so
// they use useQuery (not useSuspenseQuery) per AGENTS.md — a cache miss
// must not suspend the surrounding layout. While the query is loading
// we treat the limit as not-reached so the action stays available; the
// backend is the source of truth and will reject if the limit is hit.
/** `null` where the surface is not a workspace's: no id, so no read. */
export const usePropertiesCountLimit = (workspaceId: string | null) => {
  const propertiesCountQuery = useQuery({
    ...propertiesOptions(workspaceId ?? ""),
    enabled: workspaceId !== null,
    select: (data) => data.length,
  });
  const propertiesCountView = queryView(propertiesCountQuery);
  useQueryViewError(propertiesCountView, "usePropertiesCountLimit:query");
  const propertiesCount =
    propertiesCountView.type === "items"
      ? propertiesCountView.items
      : undefined;

  if (workspaceId === null) {
    return false;
  }
  if (propertiesCountQuery.status === "error") {
    return true;
  }
  if (propertiesCount === undefined) {
    return false;
  }
  return propertiesCount >= PROPERTIES_PER_WORKSPACE_MAX;
};

/**
 * Whether the matter is known to be full, from the last count read: a failed
 * read (reported below) is no answer, so without a count the actions stay and
 * the API refuses what does not fit.
 */
export const useEntitiesCountLimit = (workspaceId: string) => {
  const entitiesCountView = queryView(
    useQuery({ ...entitySummariesCountOptions(workspaceId) }),
  );
  useQueryViewError(entitiesCountView, "useEntitiesCountLimit:query");
  const entitiesCount =
    entitiesCountView.type === "items" ? entitiesCountView.items : undefined;

  return entitiesCount !== undefined && isEntitiesCountAtLimit(entitiesCount);
};
