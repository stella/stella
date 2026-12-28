import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";

import { templateFieldsScopeId } from "@/features/knowledge/member/use-update-template";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import type { PendingSlotRename } from "@/routes/knowledge/-components/template-studio-store";

const LINK_GONE_CODE =
  "template_clause_link_not_found" satisfies ApiRefusalCode;

type DocumentSave = {
  file: File;
  version: { current: string };
  slotRenames: readonly PendingSlotRename[];
};

/**
 * Stores the document, then renames the clause links its markers name, so a
 * link can never outlive an unsaved document edit. Both belong to one write:
 * what shows either is read again only after the last rename, never while the
 * stored document already carries a name its link does not.
 */
export const useSaveTemplateDocument = (templateId: string) => {
  const queryClient = useQueryClient();
  const save = resourceMutation({
    mutation: "saveTemplateDocument",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ file, slotRenames, version }: DocumentSave) => {
      const template = api.templates({
        templateId: toSafeId<"template">(templateId),
      });
      const { updatedAt } = unwrapApiResponse(
        await invokeCapability("templates.document.update", async (request) =>
          template.document.post(
            { file, expectedUpdatedAt: version.current },
            request,
          ),
        ),
      );

      // Even if a slot rename fails, the document already advanced the
      // revision used by the inspector's next field save.
      version.current = updatedAt;

      // Flush SEQUENTIALLY by replaying the ordered step log in recorded (edit)
      // order. A chained or cyclic reuse of a freed slot name — e.g. a swap
      // (link1 A→C, link2 B→A, link1 C→B) — is only resolvable one step at a
      // time: the collapsed final state can be an unresolvable single-pass
      // order under the per-template unique-slot constraint, so we never
      // collapse. Each step was already validated against the live document
      // when recorded, so the log order is always replayable.
      //
      // On a hard failure STOP (do not skip ahead): a later step may depend on
      // this one freeing its old slot name, so running it out of order would
      // collide. The unresolved suffix stays pending for the next save's
      // retry. A link that is gone is NOT a failure: the rename target no
      // longer exists and the step is obsolete, so drop it and keep replaying.
      // Any other not-found, such as lost access, says nothing about the link.
      const resolved: PendingSlotRename[] = [];
      for (const step of slotRenames) {
        // A network rejection must preserve the same retryable suffix as a refused PATCH.
        const renamed = await Result.tryPromise(async () =>
          unwrapApiResponse(
            await invokeCapability(
              "templates.clause-slots.update",
              async (request) =>
                template
                  .clauses({ linkId: toSafeId<"templateClause">(step.linkId) })
                  .patch({ slotName: step.slotName }, request),
            ),
          ),
        );
        if (
          renamed.isErr() &&
          !(
            APIError.is(renamed.error.cause) &&
            renamed.error.cause.code === LINK_GONE_CODE
          )
        ) {
          return {
            updatedAt,
            resolved,
            refusal: { cause: renamed.error.cause },
          };
        }
        // Success, or an obsolete step: either way this leading step is
        // resolved and drops out of the log.
        resolved.push(step);
      }
      return { updatedAt, resolved, refusal: null };
    },
  });
  return useMutation({
    scope: { id: templateFieldsScopeId(templateId) },
    networkMode: "always",
    retry: false,
    mutationFn: save,
  }).mutateAsync;
};
