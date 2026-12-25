import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  anonymizationAllowlistQueryRoot,
  workspaceAnonymizationAllowlistQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export type AnonymizationAllowlistKey = {
  workspaceId: string;
  entityId: string | null;
};

const anonymizationAllowlistKeys = {
  root: anonymizationAllowlistQueryRoot(),
  all: ({ workspaceId, entityId }: AnonymizationAllowlistKey): string[] => [
    ...anonymizationAllowlistKeys.root,
    workspaceId,
    entityId ?? "no-entity",
  ],
  /**
   * Broader prefix matching every doc's allowlist query in this
   * workspace. Use this as the SSE invalidation key when a
   * workspace- or org-scoped entry changes, so allowlists for
   * other open documents refresh too — entity-keyed queries
   * would otherwise keep stale exclusions.
   */
  workspace: workspaceAnonymizationAllowlistQueryRoot,
};

export const fetchAnonymizationAllowlist = async (
  { workspaceId, entityId }: AnonymizationAllowlistKey,
  signal?: AbortSignal,
) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });

  const response = await workspaceApi["anonymization-allowlist"].get({
    fetch: { signal: signal ?? null },
    ...(entityId ? { query: { entityId: toSafeId<"entity">(entityId) } } : {}),
  });

  return unwrapApiResponse(response);
};

export const anonymizationAllowlistOptions = ({
  workspaceId,
  entityId,
}: AnonymizationAllowlistKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: anonymizationAllowlistKeys.all({ workspaceId, entityId }),
      queryFn: async ({ signal }) =>
        await fetchAnonymizationAllowlist({ workspaceId, entityId }, signal),
    }),
    {
      // Organization events left out for workspace: the matter's status and members are not shown.
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId },
    },
  );
