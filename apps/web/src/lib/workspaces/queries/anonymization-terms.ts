import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { workspaceAnonymizationTermsQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const anonymizationTermsKeys = {
  all: workspaceAnonymizationTermsQueryRoot,
};

export const fetchAnonymizationTerms = async (
  workspaceId: string,
  signal?: AbortSignal,
) => {
  const workspaceApi = api.workspaces({
    workspaceId: toSafeId<"workspace">(workspaceId),
  });

  const response = await workspaceApi["anonymization-terms"].get({
    fetch: { signal: signal ?? null },
  });

  return unwrapApiResponse(response);
};

export const anonymizationTermsOptions = (workspaceId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: anonymizationTermsKeys.all(workspaceId),
      queryFn: async ({ signal }) =>
        await fetchAnonymizationTerms(workspaceId, signal),
    }),
    {
      // Organization events left out for workspace: the matter's status and members are not shown.
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId },
    },
  );
