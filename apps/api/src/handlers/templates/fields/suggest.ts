import { Result } from "better-result";
import * as v from "valibot";

import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  suggestTemplateFields,
  toSuggestFieldsError,
} from "@/api/lib/templates/suggest-template-fields";

const suggestFieldsBodySchema = v.object({
  text: v.pipe(v.string(), v.maxLength(200_000)),
  instructions: v.optional(v.pipe(v.string(), v.maxLength(2000))),
});

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "templates.suggest-fields" },
  description:
    "Ask the model which literal values in a slice of template text (a whole " +
    "document or just a selection) should become fillable fields, with " +
    "optional extra instructions. Returns raw suggestions of literal text, " +
    "proposed field path, and input type for a human to accept or reject; " +
    "unlike templates.prepare it never rewrites the document. Consumes AI " +
    "usage.",
  // Authoring assistance (which literals should become {{fields}}) that spends
  // org AI, so it takes the same `template: ["create"]` grant as its chat twin
  // `suggest_template_fields`; a fill-only or read-only role must not reach it.
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: true,
  },
  body: suggestFieldsBodySchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

/**
 * In-editor AI field suggestions: given a slice of template text (the whole
 * document or the current selection) plus optional extra instructions, ask the
 * model which values should become fillable fields. Returns the raw suggestions
 * — literal text + proposed field path + input type — for the editor to render
 * as accept/reject proposals. Unlike `/prepare`, it never rewrites the document;
 * wrapping the chosen span as `{{field}}` happens client-side on accept.
 */
const suggestFields = createSafeRootHandler(
  config,
  async function* ({
    orgAIConfigStatus,
    modelAdmission,
    session,
    body,
    safeDb,
    orgAIConfig,
    managedAIResidency,
    user,
  }) {
    if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
      return Result.err(storedAIConfigUnreadableError());
    }

    const organizationId = session.activeOrganizationId;
    const { text, instructions } = body;
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return Result.ok({ suggestions: [] });
    }

    const aiAnalytics = createTanStackAIAnalyticsCallbacks({
      dataClass: "customer",
      usageMetering: {
        actionType: "chat",
        organizationId,
        safeDb,
        serviceTier: "standard",
        userId: user.id,
        workspaceId: null,
      },
      feature: "templates.suggestFields",
      modelTask: "short-text",
      orgAIConfig,
      modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
      properties: { organization_id: organizationId },
      traceId: Bun.randomUUIDv7(),
    });

    const suggestions = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await suggestTemplateFields({
            admission: configuredModelAdmission({ modelAdmission }),
            documentText: trimmed,
            instructions,
            orgAIConfig,
            managedAIResidency,
            organizationId,
            aiAnalytics,
          }),
        catch: (cause) => {
          aiAnalytics.captureError(cause);
          return toSuggestFieldsError(cause);
        },
      }),
    );

    return Result.ok({ suggestions });
  },
);

export default suggestFields;
