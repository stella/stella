import { Result } from "better-result";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { OwnedResult } from "@stll/api-contract/ai-execution";
import { CHAT_PROMPT_IMPROVEMENT_STRATEGIES } from "@stll/api-contract/chat-prompt-improvement";

import type { SafeDb } from "@/api/db/safe-db-types";
import { buildPromptImprovementModelInput } from "@/api/handlers/chat/improve-prompt-instructions";
import { resolveCaching } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { aiHandlerError } from "@/api/lib/ai-error";
import {
  type CustomerCompletionDeps,
  customerCompletionDeps,
  type CustomerTextDeps,
  generateCustomerText,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { generateTanStackTextForTask } from "@/api/lib/tanstack-ai-generate";

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "chat.improve-prompt" },
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  body: v.object({
    prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(12_000)),
    strategy: v.picklist(CHAT_PROMPT_IMPROVEMENT_STRATEGIES),
    sendMode: v.union([
      v.literal(CHAT_SEND_MODE.anonymized),
      v.literal(CHAT_SEND_MODE.rawOverride),
    ]),
  }),
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies HandlerConfig;

const IMPROVE_PROMPT_TIMEOUT_MS = 20_000;
const IMPROVE_PROMPT_MAX_OUTPUT_TOKENS = 4096;

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createImprovePrompt = (
  completionDeps: (
    safeDb: SafeDb,
  ) => CustomerCompletionDeps &
    Partial<Pick<CustomerTextDeps, "generateText">> = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      actionSignal,
      body,
      modelAdmission,
      request,
      safeDb,
      session,
      user,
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

      if (body.sendMode === CHAT_SEND_MODE.anonymized) {
        return Result.err(
          new HandlerError({
            status: 403,
            message: "Prompt improvement is unavailable in anonymized mode",
          }),
        );
      }

      const prompt = body.prompt.trim();
      if (prompt.length === 0) {
        return Result.err(
          new HandlerError({
            status: 400,
            code: "chat_prompt_required",
            message: "Prompt is required",
          }),
        );
      }

      const aiAnalytics = createTanStackAIAnalyticsCallbacks({
        dataClass: "customer",
        usageMetering: {
          actionType: "chat",
          organizationId: session.activeOrganizationId,
          safeDb,
          serviceTier: "standard",
          userId: user.id,
          workspaceId: null,
        },
        feature: "chat.improve_prompt",
        modelTask: "short-text",
        orgAIConfig,
        modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
        properties: { organization_id: session.activeOrganizationId },
        traceId: Bun.randomUUIDv7(),
      });

      const improved = yield* Result.await(
        Result.tryPromise({
          try: async () => {
            const modelInput = buildPromptImprovementModelInput(
              prompt,
              body.strategy,
            );
            return await generateCustomerText(
              {
                userId: user.id,
                dataClass: "customer",
                abortSignal: actionSignal ?? request.signal,
                deadlineMs: IMPROVE_PROMPT_TIMEOUT_MS,
                analytics: aiAnalytics,
                caching: resolveCaching({
                  promptCachingEnabled,
                  task: "short-text",
                  scopeKey: null,
                }),
                finishPolicy: "require-complete",
                messages: modelInput.messages,
                maxOutputTokens: IMPROVE_PROMPT_MAX_OUTPUT_TOKENS,
                organizationId: session.activeOrganizationId,
                admission: configuredModelAdmission({ modelAdmission }),
                orgAIConfig,
                orgAIConfigStatus,
                managedAIResidency,
                task: "short-text",
                serviceTier: "standard",
                system: modelInput.system,
                systemPromptOrigin: "server-built",
                // Prompt improvement is thread-less and workspace-less: the
                // handler holds no workspace scope, so there is no tenant set to
                // guard against without an extra accessible-workspaces query on
                // an interactive path.
                tenantWorkspaceIds: [],
              },
              {
                generateText: async (cloud) =>
                  await generateTanStackTextForTask(cloud),
                ...completionDeps(safeDb),
              },
            );
          },
          catch: (error) => {
            aiAnalytics.captureError(error);
            return aiHandlerError(error, {
              status: 502,
              message: "Improve prompt failed",
            });
          },
        }),
      );
      const improvedPrompt = improved.text.trim();
      if (improvedPrompt.length === 0) {
        return Result.err(
          new HandlerError({
            status: 502,
            code: "internal_error",
            message: "Empty improved prompt",
          }),
        );
      }

      return Result.ok({
        prompt: improvedPrompt,
        ranOn: ranOnOf(improved.execution),
      } satisfies OwnedResult<{ prompt: string }>);
    },
  );

export default createImprovePrompt();
