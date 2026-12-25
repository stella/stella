import { queryOptions } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import {
  APIError,
  shouldRetryAPIRequest,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { ROUTE_QUERY_STALE_TIME_MS } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { entityReadKey } from "./entity-keys.logic";

export type HiddenTextKey = {
  entityId: string;
  fieldId: string;
  workspaceId: string;
};

const hiddenTextKeys = {
  all: ({ entityId, workspaceId }: HiddenTextKey) =>
    entityReadKey(workspaceId, entityId, "hidden-text"),
  file: (key: HiddenTextKey) => [...hiddenTextKeys.all(key), key.fieldId],
};

/**
 * What the check for hidden text found in one file of a document. Under the
 * document's own key: the server names the document when a check finishes.
 */
export const hiddenTextOptions = ({
  entityId,
  fieldId,
  workspaceId,
}: HiddenTextKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: hiddenTextKeys.file({ entityId, fieldId, workspaceId }),
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) => {
        const file = api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) })
          .field({ fieldId: toSafeId<"field">(fieldId) });
        return unwrapApiResponse(
          await file["hidden-text"].get({ fetch: { signal } }),
        );
      },
      // A check that has not run yet may finish any moment.
      staleTime: ({ state }) =>
        state.data?.status === "none" ? 0 : ROUTE_QUERY_STALE_TIME_MS,
    }),
    {
      // Not refreshed by field: the file under a field stays the same; another file is another field.
      // Not refreshed by entity_version: a new or deleted version is announced for its document.
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

export type HiddenTextCheck = Awaited<
  ReturnType<NonNullable<ReturnType<typeof hiddenTextOptions>["queryFn"]>>
>;

/** A server that does not know this request yet has nothing to say. */
export const hiddenTextView = <TError>(
  query: UseQueryResult<HiddenTextCheck, TError>,
): QueryView<HiddenTextCheck, TError> => {
  const view = queryView(query);
  return view.type === "error" &&
    APIError.is(view.error) &&
    view.error.status === 404
    ? { type: "empty" }
    : view;
};

export type HiddenTextFindings = Extract<
  HiddenTextCheck,
  { status: "found" }
>["findings"];

export type HiddenTextFinding = HiddenTextFindings["hidden"][number];
