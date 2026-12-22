import { useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceMutation } from "@/lib/workspace-realtime";

export type TemplatePatch = Parameters<
  ReturnType<typeof api.templates>["post"]
>[0];

type UpdateTemplateInput = {
  templateId: string;
  patch: TemplatePatch;
  /** Kept on the save for the views that read it back. */
  meta?: Record<string, unknown>;
};

/** The one queue of a template's field saves, from every view. */
export const templateFieldsScopeId = (templateId: string) =>
  `template-fields:${templateId}`;

/**
 * Saves a template's name, category, tags, languages or guidance. The server
 * changes only the fields the patch names; a refused save rejects. One
 * template's saves reach the server in the order they were made, whichever
 * view made them.
 */
export const useUpdateTemplate = () => {
  const queryClient = useQueryClient();
  const updateTemplate = resourceMutation({
    mutation: "updateTemplate",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      templateId,
      patch,
    }: Pick<UpdateTemplateInput, "templateId" | "patch">) =>
      unwrapApiResponse(
        await invokeCapability("templates.update", async (request) =>
          api.templates({ templateId }).post(patch, request),
        ),
      ),
  });
  return async ({ templateId, patch, meta }: UpdateTemplateInput) =>
    await queryClient
      .getMutationCache()
      .build(queryClient, {
        scope: { id: templateFieldsScopeId(templateId) },
        // Offline, the save fails with its message instead of waiting unseen.
        networkMode: "always",
        ...(meta && { meta }),
        mutationFn: async (variables: TemplatePatch) =>
          await updateTemplate({ templateId, patch: variables }),
      })
      .execute(patch);
};
