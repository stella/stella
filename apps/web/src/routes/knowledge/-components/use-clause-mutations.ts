import { useMutation, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceMutation } from "@/lib/workspace-realtime";

type ClausePost = Parameters<ReturnType<typeof api.clauses>["post"]>[0];

/** The clause's fields around its text; the text has its own save. */
export type ClauseFieldsPatch = Omit<
  NonNullable<ClausePost>,
  "body" | "expectedBody" | "snapshotVersion"
>;

/**
 * Saves a clause's category, language, description or usage notes, or its
 * title, which templates also show beside the slots they fill from it. One
 * clause's saves reach the server in the order they were made.
 */
export const useUpdateClause = (clauseId: string) => {
  const queryClient = useQueryClient();
  const postFields = async (patch: ClauseFieldsPatch) =>
    unwrapApiResponse(
      await invokeCapability("clauses.update", async (request) =>
        api.clauses({ clauseId }).post(patch, request),
      ),
    );
  const updateClause = resourceMutation({
    mutation: "updateClause",
    queryClient,
    scope: { type: "organization" },
    mutationFn: postFields,
  });
  const renameClause = resourceMutation({
    mutation: "renameClause",
    queryClient,
    scope: { type: "organization" },
    mutationFn: postFields,
  });
  return useMutation({
    scope: { id: `clause-fields:${clauseId}` },
    mutationFn: async (patch: ClauseFieldsPatch) =>
      await (patch.title === undefined ? updateClause : renameClause)(patch),
  });
};
