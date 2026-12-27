import { useMutation, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceMutation } from "@/lib/workspace-realtime";
import { INLINE_FIELD_SAVE } from "@/routes/knowledge/-components/use-last-field-save";

/** Shared by the fields and text of one mounted clause editor. */
export const createClauseVersion = (opened: string) => {
  let value = opened;
  return {
    read: () => value,
    acknowledge: (updatedAt: string) => {
      value = updatedAt;
    },
  };
};
export type ClauseVersion = ReturnType<typeof createClauseVersion>;

type ClausePost = Parameters<ReturnType<typeof api.clauses>["post"]>[0];

/** The clause's fields around its text; the text has its own save. */
export type ClauseFieldsPatch = Omit<
  NonNullable<ClausePost>,
  "body" | "expectedBody" | "snapshotVersion" | "expectedUpdatedAt"
>;

/** The one queue of a clause's field saves, from every view. */
export const clauseFieldsScopeId = (clauseId: string) =>
  `clause-fields:${clauseId}`;

/**
 * Saves a clause's category, language, description or usage notes, or its
 * title, which templates also show beside the slots they fill from it. One
 * clause's saves reach the server in the order they were made.
 */
export const useUpdateClause = (clauseId: string, version: ClauseVersion) => {
  const queryClient = useQueryClient();
  const postFields = async (patch: ClauseFieldsPatch) => {
    const saved = unwrapApiResponse(
      await invokeCapability("clauses.update", async (request) =>
        api
          .clauses({ clauseId })
          .post({ ...patch, expectedUpdatedAt: version.read() }, request),
      ),
    );
    version.acknowledge(saved.updatedAt);
    return saved;
  };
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
    scope: { id: clauseFieldsScopeId(clauseId) },
    meta: INLINE_FIELD_SAVE,
    mutationFn: async (patch: ClauseFieldsPatch) =>
      await (patch.title === undefined ? updateClause : renameClause)(patch),
  });
};
