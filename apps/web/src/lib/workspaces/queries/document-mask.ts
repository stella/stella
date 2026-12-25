import { queryOptions, skipToken } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";

import { api } from "@/lib/api";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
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

const OVER_LIMIT_CODE =
  "document_mask_over_limit" as const satisfies ApiRefusalCode;

/**
 * What to say when the document is too long for the organization's terms, also
 * when an export failed for it. Undefined for every other failure: this one
 * repeats until the terms or the document change.
 */
export const documentMaskLimitMessage = (
  error: unknown,
): string | undefined => {
  const refusal = ClientOperationError.is(error) ? error.cause : error;
  return APIError.is(refusal) && refusal.code === OVER_LIMIT_CODE
    ? refusal.message
    : undefined;
};

const repeatsOnReturn = ({ state }: { state: { error: unknown } }) =>
  documentMaskLimitMessage(state.error) === undefined;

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
      // A search that ran into the limit runs into it again: it repeats when the
      // terms or the document change, or when the person asks.
      refetchOnWindowFocus: repeatsOnReturn,
      refetchOnReconnect: repeatsOnReturn,
    }),
    {
      // Not refreshed by entity: the search reads the document's file, and a new or deleted one is announced for the files.
      // Organization events left out for workspace: the matter's status and members are not shown.
      resources: [
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.USER_FILE,
      ],
      scope: { type: "workspace", workspaceId },
    },
  );
