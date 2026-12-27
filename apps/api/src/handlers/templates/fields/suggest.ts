import { Result } from "better-result";
import * as v from "valibot";

import type { OwnedResult } from "@stll/api-contract/ai-execution";

import {
  customerCompletionDeps,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import { requestTimeoutFor } from "@/api/lib/load/request-time-limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import {
  SUGGEST_TIMEOUT_MS,
  type SuggestedTemplateField,
  suggestTemplateFields,
  type TemplateFieldsCompletionDeps,
  toSuggestFieldsError,
} from "@/api/lib/templates/suggest-template-fields";
import { noMatter } from "@/api/lib/usage/usage-attribution";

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
  requestTimeoutMs: requestTimeoutFor(SUGGEST_TIMEOUT_MS),
  realtime: noResourceSetUpdates(
    "The suggestions go back to the caller and nothing is stored until one is accepted and saved.",
  ),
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
// Suggestions that were written say where; no text to read ran nowhere.
type SuggestFieldsResult =
  | OwnedResult<{ suggestions: SuggestedTemplateField[] }>
  | { suggestions: []; ranOn?: never };

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createSuggestFields = (
  completionDeps: TemplateFieldsCompletionDeps = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      modelAdmission,
      session,
      body,
      request,
      safeDb,
      user,
      getOrgAISettings,
    }) {
      const budget = createRequestBudget({
        workMs: SUGGEST_TIMEOUT_MS,
        signal: request.signal,
      });
      const { managedAIResidency, orgAIConfig, orgAIConfigStatus } =
        aiWorkSettings(await getOrgAISettings());

      const organizationId = session.activeOrganizationId;
      const { text, instructions } = body;
      const trimmed = text.trim();
      if (trimmed.length === 0) {
        return Result.ok<SuggestFieldsResult>({ suggestions: [] });
      }

      const aiAnalytics = createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId,
          safeDb,
          serviceTier: "standard",
          userId: user.id,
          workspaceId: noMatter("organization"),
        },
        feature: "templates.suggestFields",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
        properties: { organization_id: organizationId },
        traceId: Bun.randomUUIDv7(),
      });

      const deadlineMs = yield* budget.remaining();
      const suggested = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await suggestTemplateFields({
              completion: completionDeps(safeDb),
              deadlineMs,
              admission: configuredModelAdmission({ modelAdmission }),
              documentText: trimmed,
              instructions,
              orgAIConfig,
              orgAIConfigStatus,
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

      return Result.ok<SuggestFieldsResult>({
        suggestions: suggested.suggestions,
        ranOn: ranOnOf(suggested.execution),
      });
    },
  );

export default createSuggestFields();
