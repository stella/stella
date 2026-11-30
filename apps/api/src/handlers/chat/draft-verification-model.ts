import type { ChatMiddleware } from "@tanstack/ai";

import type { DraftVerifierGenerate } from "@/api/handlers/chat/draft-verification";
import { draftVerifierOutputSchema } from "@/api/handlers/chat/draft-verification-schema";
import type { CachingDecision } from "@/api/lib/ai-config";
import type { TanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import { chatRequestOptions } from "@/api/lib/chat/chat-request";
import {
  guardModelMessages,
  redactModelSystemPrompt,
} from "@/api/lib/chat/model-ingress-guard";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import {
  abortControllerFromSignal,
  generateTanStackChatObject,
} from "@/api/lib/tanstack-ai-generate";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";

/** The analytics feature a turn's draft check is metered under. */
export const DRAFT_VERIFICATION_FEATURE = "chat.draft_verification";

/** Room for the most findings the schema admits, with their quotes. */
const DRAFT_VERIFICATION_MAX_OUTPUT_TOKENS = 8000;

type CreateDraftVerifierGenerateOptions = {
  /** The turn's resolved model: its provider, key and model selection. */
  model: ResolvedTanStackTextModel;
  admission: ModelDispatchAdmission;
  /**
   * The turn's usage metering for this call, built by the same factory as
   * the turn's own model requests (`createChatAttemptAnalytics`).
   */
  analytics: TanStackAIAnalyticsCallbacks;
  /** Adds the call's tokens to the turn's spend, as a child run does. */
  turnBudget: ChatMiddleware;
  caching: CachingDecision;
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  /** External model-dispatch boundary; supplied by focused tests. */
  generateObject?: typeof generateTanStackChatObject | undefined;
};

/**
 * The draft check's model call, on the turn's own model and admission and
 * metered on the turn's usage path. Its messages pass the model-ingress guard
 * for the turn's tenant set; they are built from the turn's provider-bound
 * history, which already crossed the third-party boundary.
 */
export const createDraftVerifierGenerate =
  ({
    model,
    admission,
    analytics,
    turnBudget,
    caching,
    tenantWorkspaceIds,
    generateObject = generateTanStackChatObject,
  }: CreateDraftVerifierGenerateOptions): DraftVerifierGenerate =>
  async ({ system, messages, abortSignal }) =>
    await generateObject({
      threadId: Bun.randomUUIDv7(),
      userId: admission.userId,
      admission,
      model,
      adapter: model.adapter,
      messages: guardModelMessages({
        messages,
        workspaceIds: tenantWorkspaceIds,
      }),
      outputSchema: draftVerifierOutputSchema,
      tenantWorkspaceIds,
      abortController: abortControllerFromSignal(abortSignal),
      ...chatRequestOptions({
        caching,
        maxOutputTokens: DRAFT_VERIFICATION_MAX_OUTPUT_TOKENS,
        model,
        modelTools: [],
        serviceTier: "standard",
        system: redactModelSystemPrompt({
          system,
          workspaceIds: tenantWorkspaceIds,
        }),
        temperature: undefined,
      }),
      middleware: [analytics.middleware, turnBudget],
    });
