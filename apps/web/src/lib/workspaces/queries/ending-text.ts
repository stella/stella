import { onlineManager, queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** What a deletion is about to end: the matter, items of it, or one version. */
export type EndingTarget =
  | { type: "matter" }
  | { type: "items"; entityIds: readonly string[] }
  | { type: "version"; versionId: string };

const requestFor = (target: EndingTarget) => {
  switch (target.type) {
    case "matter":
      return { type: "matter" as const };
    case "items":
      return {
        type: "items" as const,
        entityIds: target.entityIds.map((id) => toSafeId<"entity">(id)),
      };
    case "version":
      return {
        type: "version" as const,
        versionId: toSafeId<"entityVersion">(target.versionId),
      };
    default:
      target satisfies never;
      return panic("Unhandled ending target");
  }
};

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
      // Without a network the question fails and says so; a paused one would
      // look like a check that never ends.
      networkMode: "always",
      retry: (failureCount, error) =>
        onlineManager.isOnline() && shouldRetryAPIRequest(failureCount, error),
      queryFn: async ({ signal }) => {
        const matter = api.entities({
          workspaceId: toSafeId<"workspace">(workspaceId),
        });
        return await invokeAppOnlyWrite("entities.ending-text.read", async () =>
          unwrapApiResponse(
            await matter["ending-text"].post(requestFor(target), {
              fetch: { signal, cache: "no-store" },
            }),
          ),
        );
      },
    }),
    {
      resources: [RESOURCE_TYPE.WORKSPACE, RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );
