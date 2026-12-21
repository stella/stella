import { queryOptions } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { workspaceAnonymizationTermsQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";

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
  queryOptions({
    queryKey: anonymizationTermsKeys.all(workspaceId),
    queryFn: async ({ signal }) =>
      await fetchAnonymizationTerms(workspaceId, signal),
  });
