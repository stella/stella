import { Result } from "better-result";
import * as v from "valibot";

import type { AiExtractablePropertyContent } from "@/api/db/schema-validators";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { defaultVarcharSchema } from "@/api/lib/custom-schema";
import {
  type ColumnPromptCompletionDeps,
  suggestColumnPrompt,
} from "@/api/lib/properties/column-prompt-suggestion";

const suggestableContentType = v.picklist([
  "text",
  "single-select",
  "multi-select",
  "date",
  "int",
  "money",
]);

// Both directions of the mirror: a prompt can be drafted for exactly the kinds
// a model fills, and a kind added to either side fails here.
type MirroredContentType = v.InferOutput<typeof suggestableContentType>;
type ExtractableContentType = AiExtractablePropertyContent["type"];
true satisfies MirroredContentType extends ExtractableContentType
  ? ExtractableContentType extends MirroredContentType
    ? true
    : never
  : never;

const suggestPromptBodySchema = v.object({
  name: defaultVarcharSchema,
  contentType: suggestableContentType,
  options: v.optional(
    v.pipe(
      v.array(
        v.object({
          value: v.pipe(v.string(), v.minLength(1), v.maxLength(1000)),
        }),
      ),
      v.maxLength(500),
    ),
  ),
  currentPrompt: v.optional(v.pipe(v.string(), v.maxLength(2000))),
  instruction: v.pipe(v.string(), v.minLength(1), v.maxLength(2000)),
});

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "properties.suggest-prompt" },
  description:
    "Draft or refine a column's extraction prompt with the model, from the " +
    "column name, value type, select options, a free-text instruction, and " +
    "optionally the prompt as it stands. Returns one single-line prompt of " +
    "at most 280 characters and stores nothing. Consumes AI usage.",
  permissions: { property: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: true,
  },
  body: suggestPromptBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies WorkspaceHandlerConfig;

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createSuggestPrompt = (
  completionDeps: ColumnPromptCompletionDeps = customerCompletionDeps,
) =>
  createSafeHandler(
    config,
    // oxlint-disable-next-line require-yield -- createSafeHandler mandates AsyncGenerator; no DB ops to Result.await
    async function* ({
      modelAdmission,
      body,
      request,
      safeDb,
      session,
      user,
      workspaceId,
      getOrgAISettings,
    }) {
      const {
        managedAIResidency,
        orgAIConfig,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = await getOrgAISettings();
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }

      return await suggestColumnPrompt({
        completion: completionDeps(safeDb),
        admission: configuredModelAdmission({ modelAdmission }),
        draft: {
          name: body.name,
          contentType: body.contentType,
          options: body.options?.map((option) => option.value),
          currentPrompt: body.currentPrompt,
          instruction: body.instruction,
        },
        context: { kind: "workspace", workspaceId },
        organizationId: session.activeOrganizationId,
        userId: user.id,
        orgAIConfig,
        orgAIConfigStatus,
        managedAIResidency,
        promptCachingEnabled,
        safeDb,
        abortSignal: request.signal,
      });
    },
  );

export default createSuggestPrompt();
