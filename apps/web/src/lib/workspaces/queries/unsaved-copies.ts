import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { entitiesKeys } from "./entities";

type UnsavedCopiesTarget = { workspaceId: string; entityId: string };

type UnsavedCopiesKey = UnsavedCopiesTarget & {
  organizationId: string;
  userId: string;
  before?: string | undefined;
};

export const unsavedCopiesKeys = {
  all: ({ workspaceId, entityId }: UnsavedCopiesTarget) => [
    ...entitiesKeys.versions(workspaceId, entityId),
    "unsaved-copies",
  ],
};

/** The person's own texts of a document that never became a saved one. */
export const unsavedCopiesOptions = ({
  organizationId,
  userId,
  before,
  workspaceId,
  entityId,
}: UnsavedCopiesKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...unsavedCopiesKeys.all({ workspaceId, entityId }),
        organizationId,
        userId,
        before ?? null,
      ],
      gcTime: 0,
      // Another tab or device may have kept or settled one meanwhile.
      staleTime: 0,
      refetchOnWindowFocus: "always",
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) => {
        const document = api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) });
        const response = await document["unsaved-copies"].get({
          query: before
            ? { before: toSafeId<"unsavedDocumentCopy">(before) }
            : {},
          fetch: { signal, cache: "no-store" },
        });
        return unwrapApiResponse(response);
      },
    }),
    {
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export type UnsavedCopy = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof unsavedCopiesOptions>["queryFn"]> & object
  >
>["copies"][number];
