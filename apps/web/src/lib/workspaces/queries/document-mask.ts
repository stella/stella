import { queryOptions, skipToken } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { workspaceAnonymizationTermsQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

export const fetchDocumentMask = async (
  workspaceId: string,
  fieldId: string,
  signal?: AbortSignal,
) => {
  const files = api.files({ workspaceId: toSafeId<"workspace">(workspaceId) });
  return unwrapApiResponse(
    await files["document-mask"]({ fieldId: toSafeId<"field">(fieldId) }).get({
      fetch: { signal: signal ?? null },
    }),
  );
};

const documentMaskKey = (workspaceId: string, fieldId: string | null) =>
  [
    ...workspaceAnonymizationTermsQueryRoot(workspaceId),
    "document-mask",
    fieldId,
  ] as const;

export const documentMaskOptions = ({
  workspaceId,
  fieldId,
}: {
  workspaceId: string;
  fieldId: string | null;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: documentMaskKey(workspaceId, fieldId),
      queryFn:
        fieldId === null
          ? skipToken
          : async ({ signal }) =>
              await fetchDocumentMask(workspaceId, fieldId, signal),
      gcTime: 0,
      staleTime: 0,
    }),
    {
      resources: [
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.USER_FILE,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );
