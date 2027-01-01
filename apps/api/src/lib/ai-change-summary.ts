import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
/**
 * AI summary of the changes between two document versions. Shared by
 * the template Studio history and the entity (.docx file) version
 * panel; both resolve version content server-side and pass only the
 * computed diff text here. Uses the same structured-output plumbing
 * as `suggest-template-fields` (generateTanStackObjectForTask).
 */
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { resolveCaching } from "@/api/lib/ai-config";
import type { OrgAIConfigStatus } from "@/api/lib/ai-config-loader-core";
import {
  type CustomerCompletionDeps,
  type CustomerObjectDeps,
  generateCustomerObject,
} from "@/api/lib/ai-execution/customer-completion";
import type { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { type DocumentPrompt, documentPrompt } from "@/api/lib/prompt-safety";
import type { AIExecutionRecord } from "@/api/lib/rate-limit/action-desktop-paths";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";

const SUMMARY_TIMEOUT_MS = 30_000;

// strictObject (not object): OpenAI strict structured output rejects
// schema objects without `additionalProperties: false`.
/** Read by the structured-output role contract test. @public */
export const changeSummarySchema = v.strictObject({
  summary: v.string(),
});

const SYSTEM_PROMPT =
  "You summarize the difference between two versions of a legal document. " +
  "Write 1-3 short sentences describing what changed, in the document's own " +
  "language. Describe only what the diff shows; never invent details.";

/** Where a version summary is written: the member's computer or the cloud. */
export type VersionSummaryCompletionDeps = (
  safeDb: SafeDb,
) => CustomerCompletionDeps &
  Partial<Pick<CustomerObjectDeps, "generateObject">>;

type SummarizeVersionDiffOptions = {
  completion: ReturnType<VersionSummaryCompletionDeps>;
  diffText: string;
  orgAIConfig: OrgAIConfig | null;
  orgAIConfigStatus: OrgAIConfigStatus;
  managedAIResidency: ManagedAIResidency;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  aiAnalytics: ReturnType<typeof createTanStackAIAnalyticsCallbacks>;
  abortSignal?: AbortSignal | undefined;
  deadlineMs?: number | undefined;
};

/**
 * The summary, and where it was written. Throws on model failure; callers
 * wrap with Result.tryPromise.
 */
export const summarizeVersionDiff = async ({
  completion,
  diffText,
  orgAIConfig,
  orgAIConfigStatus,
  managedAIResidency,
  organizationId,
  admission,
  aiAnalytics,
  abortSignal,
  deadlineMs,
}: SummarizeVersionDiffOptions): Promise<{
  summary: string;
  execution: AIExecutionRecord;
}> => {
  const answered = await generateCustomerObject(
    {
      dataClass: "customer",
      task: "short-text",
      orgAIConfig,
      orgAIConfigStatus,
      storedChat: null,
      managedAIResidency,
      organizationId,
      admission,
      userId: admission.userId,
      // Shared by root-scoped and workspace-scoped callers; no workspace id is
      // threaded through this helper's options.
      tenantWorkspaceIds: [],
      analytics: aiAnalytics,
      caching: resolveCaching({
        promptCachingEnabled: false,
        task: "short-text",
        scopeKey: organizationId,
      }),
      system: SYSTEM_PROMPT,
      prompt:
        documentPrompt`Diff between the previous and the new version ("+ " added, "- " removed, "@@" unchanged lines elided):\n\n${diffText}` satisfies DocumentPrompt,
      outputSchema: changeSummarySchema,
      serviceTier: "standard",
      abortSignal,
      deadlineMs:
        deadlineMs === undefined
          ? SUMMARY_TIMEOUT_MS
          : Math.min(SUMMARY_TIMEOUT_MS, deadlineMs),
    },
    {
      generateObject: async (cloud) =>
        await generateTanStackObjectForTask(cloud),
      ...completion,
    },
  );

  return { summary: answered.object.summary, execution: answered.execution };
};
