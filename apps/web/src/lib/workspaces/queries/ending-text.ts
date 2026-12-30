import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** What a deletion is about to end: items of a matter, or one version. */
export type EndingTarget =
  | { type: "items"; entityIds: readonly string[] }
  | { type: "version"; versionId: string };

type EndingTextKey = {
  organizationId: string;
  userId: string;
  workspaceId: string;
  target: EndingTarget;
  /** Which time it is asked; asking again never shows the earlier answer. */
  question: number;
};

/** Whose saved, unpublished text a deletion would end, as this person may know it. */
export const endingTextOptions = ({
  organizationId,
  userId,
  workspaceId,
  target,
  question,
}: EndingTextKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...entitiesKeys.all(workspaceId),
        "ending-text",
        organizationId,
        userId,
        target,
        question,
      ],
      // Each question is about the text there is now.
      gcTime: 0,
      staleTime: 0,
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) => {
        const matter = api.entities({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });
        return await invokeAppOnlyWrite("entities.ending-text.read", async () =>
          unwrapApiResponse(
            await matter["ending-text"].post(
              target.type === "items"
                ? {
                    type: "items",
                    entityIds: target.entityIds.map((id) =>
                      toSafeId<"entity">(id),
                    ),
                  }
                : {
                    type: "version",
                    versionId: toSafeId<"entityVersion">(target.versionId),
                  },
              { fetch: { signal, cache: "no-store" } },
            ),
          ),
        );
      },
    }),
    {
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );
