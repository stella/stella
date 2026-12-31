import type { DocumentPart } from "@tanstack/ai";
import type { AnthropicDocumentMetadata } from "@tanstack/ai-anthropic";
import { Result } from "better-result";

import { type OrgAIConfig, resolveCaching } from "@/api/lib/ai-config";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  BBOX_SYSTEM_PROMPT,
  type BBoxItem,
  bboxOutputSchema,
  buildBBoxUserMessage,
} from "@/api/lib/bbox/ai-prompts";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { WorkflowIntegrationError } from "@/api/lib/errors/tagged-errors";
import type { ModelPdf } from "@/api/lib/files/visible-pdf";
import type { DocumentMessages } from "@/api/lib/prompt-safety";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { markTanStackCacheBreakpoint } from "@/api/lib/tanstack-ai-caching";
import { generateTanStackObjectForTask } from "@/api/lib/tanstack-ai-generate";
import type { uncountedUsage } from "@/api/lib/usage/usage-attribution";

type GenerateBBoxDataProps = {
  pdfData: ModelPdf;
  prompt: string;
  fieldContent: string;
  justificationText: string;
  abortSignal: AbortSignal;
  deadlineMs: number;
  justificationId: string;
  usageMetering: ReturnType<typeof uncountedUsage>;
  organizationId: SafeId<"organization">;
  admission: ModelDispatchAdmission;
  pageNumber: number;
  workspaceId: SafeId<"workspace">;
  orgAIConfig?: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCachingEnabled: boolean;
  /** External model-dispatch boundary; supplied by focused integration tests. */
  generateObjectForTask?: typeof generateTanStackObjectForTask | undefined;
};

export const generateBBoxData = async ({
  pdfData,
  prompt,
  fieldContent,
  justificationText,
  abortSignal,
  deadlineMs,
  justificationId,
  usageMetering,
  organizationId,
  admission,
  pageNumber,
  workspaceId,
  orgAIConfig,
  managedAIResidency,
  promptCachingEnabled,
  generateObjectForTask = generateTanStackObjectForTask,
}: GenerateBBoxDataProps): Promise<
  Result<BBoxItem[], WorkflowIntegrationError>
> => {
  const caching = resolveCaching({
    promptCachingEnabled,
    task: "pdf",
    scopeKey: justificationId,
  });
  const aiAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    feature: "bbox.generate",
    modelTask: "pdf",
    organizationId,
    orgAIConfig: orgAIConfig ?? null,
    modelTier: admission.modelTier,
    usageMetering,
    properties: {
      justification_id: justificationId,
      organization_id: organizationId,
      page_number: pageNumber,
      workspace_id: workspaceId,
    },
    sessionId: justificationId,
    traceId: Bun.randomUUIDv7(),
  });

  const generated = await Result.tryPromise({
    try: async () => {
      const pdfPart: DocumentPart<AnthropicDocumentMetadata> = {
        type: "document",
        source: {
          type: "data",
          value: pdfData.toBase64(),
          mimeType: "application/pdf",
        },
      };
      const result = await generateObjectForTask({
        userId: admission.userId,
        dataClass: "customer",
        task: "pdf",
        serviceTier: "standard",
        orgAIConfig,
        managedAIResidency,
        organizationId,
        admission,
        tenantWorkspaceIds: [workspaceId],
        analytics: aiAnalytics,
        caching,
        system: BBOX_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              markTanStackCacheBreakpoint(pdfPart, { decision: caching }),
              {
                type: "text",
                content: buildBBoxUserMessage({
                  prompt,
                  fieldContent,
                  justificationText,
                }),
              },
            ],
          },
        ] satisfies DocumentMessages,
        outputSchema: bboxOutputSchema,
        abortSignal,
        deadlineMs,
      });

      return result.boxes;
    },
    catch: (error) => {
      aiAnalytics.captureError(error);

      return new WorkflowIntegrationError({
        message: "BBox AI generation failed",
        cause: error,
      });
    },
  });

  // An empty list is an answer, not a failure: the system prompt asks
  // for the minimum number of boxes, and a cited page whose content
  // the model matches nothing on legitimately yields none. Only the
  // provider call itself can fail here.
  return generated;
};
