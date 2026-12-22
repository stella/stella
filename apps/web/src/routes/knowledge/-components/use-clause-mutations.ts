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

/** Saves a clause's title, category, language, description or usage notes. */
export const useUpdateClause = (clauseId: string) => {
  const queryClient = useQueryClient();
  const updateClause = resourceMutation({
    mutation: "updateClause",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (patch: ClauseFieldsPatch) =>
      unwrapApiResponse(
        await invokeCapability("clauses.update", async (request) =>
          api.clauses({ clauseId }).post(patch, request),
        ),
      ),
  });
  return useMutation({ mutationFn: updateClause });
};
