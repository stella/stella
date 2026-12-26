import { useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { type SafeId, toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

export type ClauseLink = {
  clauseId: SafeId<"clause">;
  variantId?: SafeId<"clauseVariant">;
  slotName?: string;
};

/** Links a clause into one template. A refused link rejects. */
export const useLinkTemplateClause = (templateId: string) => {
  const idempotentSubmit = useIdempotentSubmit();
  const queryClient = useQueryClient();
  return resourceMutation({
    mutation: "linkTemplateClause",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (body: ClauseLink) =>
      unwrapApiResponse(
        await idempotentSubmit.run({
          operation: `templates.${templateId}.clauses.create`,
          body,
          send: async (payload, replay) =>
            await invokeCapability("templates.clauses.link", async (request) =>
              api
                .templates({ templateId: toSafeId<"template">(templateId) })
                .clauses.put(payload, {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                }),
            ),
        }),
      ),
  });
};
