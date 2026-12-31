import { Result } from "better-result";

import type { OwnedResult } from "@stll/api-contract/ai-execution";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  summarizeVersionDiff,
  type VersionSummaryCompletionDeps,
} from "@/api/lib/ai-change-summary";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import { aiHandlerError } from "@/api/lib/ai-error";
import { ranOnOf } from "@/api/lib/ai-execution/customer-completion";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { buildLineDiffSegments, diffSegmentsToText } from "@/api/lib/text-diff";
import { noMatter } from "@/api/lib/usage/usage-attribution";

type SummarizeVersionChangeOptions = {
  completion: ReturnType<VersionSummaryCompletionDeps>;
  prevText: string;
  currentText: string;
  /** Analytics feature the model call is reported under. */
  feature: string;
  orgAIConfig: OrgAIConfig | null;
  orgAIConfigStatus: OrgAIConfigStatus;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  safeDb: SafeDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  budget?: RequestBudget | undefined;
};

/**
 * Prose summary of the line diff between two version texts, metered to the
 * caller. `null` when the texts are identical, without calling the model.
 */
export const summarizeVersionChange = async ({
  completion,
  prevText,
  currentText,
  feature,
  orgAIConfig,
  orgAIConfigStatus,
  managedAIResidency,
  organizationId,
  admission,
  safeDb,
  userId,
  workspaceId,
  budget,
}: SummarizeVersionChangeOptions): Promise<
  Result<OwnedResult<{ summary: string }> | null, HandlerError>
> => {
  const segments = buildLineDiffSegments(prevText, currentText);
  if (segments.length === 0) {
    return Result.ok(null);
  }

  let deadlineMs: number | undefined;
  if (budget !== undefined) {
    const remaining = budget.remaining();
    if (Result.isError(remaining)) {
      return Result.err(remaining.error);
    }
    deadlineMs = remaining.value;
  }

  const aiAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "chat",
      organizationId,
      safeDb,
      serviceTier: "standard",
      userId,
      workspaceId: workspaceId ?? noMatter("unscoped_request"),
    },
    feature,
    modelTask: "short-text",
    orgAIConfig,
    modelTier: admission.modelTier,
    properties: { organization_id: organizationId },
    traceId: Bun.randomUUIDv7(),
  });

  return await Result.tryPromise({
    try: async () =>
      await summarizeVersionDiff({
        completion,
        diffText: diffSegmentsToText(segments),
        orgAIConfig,
        orgAIConfigStatus,
        managedAIResidency,
        organizationId,
        admission,
        aiAnalytics,
        abortSignal: budget?.signal,
        deadlineMs,
      }).then(({ summary, execution }) => ({
        summary,
        ranOn: ranOnOf(execution),
      })),
    catch: (cause) => {
      aiAnalytics.captureError(cause);
      const error = aiHandlerError(cause, {
        status: 500,
        message: "Failed to summarize version changes",
      });
      return budget ? budget.explain(error) : error;
    },
  });
};
