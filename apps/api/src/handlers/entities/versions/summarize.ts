import { Result } from "better-result";

import type { OwnedResult } from "@stll/api-contract/ai-execution";

import { loadEntityVersionDiffSources } from "@/api/handlers/entities/version-diff-sources";
import {
  summarizeVersionDiff,
  type VersionSummaryCompletionDeps,
} from "@/api/lib/ai-change-summary";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import {
  customerCompletionDeps,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { buildLineDiffSegments, diffSegmentsToText } from "@/api/lib/text-diff";

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "versions.summarize" },
  contentDelivery: {
    type: "none",
    reason: "Returns a version summary rather than stored-file bytes.",
  },
  description:
    "Summarize in prose what changed between one document version and its " +
    "predecessor, over the same server-resolved text diff " +
    "entities.versions.diff returns. Returns summary null for identical " +
    "versions, skipping the model call entirely. Consumes AI usage.",
  permissions: { workspace: ["read"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  access: "write",
  params: workspaceParams({
    entityId: resourceIdSchema("entity"),
    versionId: resourceIdSchema("entityVersion"),
  }),
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
} satisfies WorkspaceHandlerConfig;

/**
 * AI summary of what changed in an entity version's DOCX compared
 * to its predecessor. Both versions are resolved server-side from
 * the IDs after the workspace check; the client never supplies diff
 * text. Returns `summary: null` when the versions are identical.
 */
// A written summary says where it ran; identical versions ran nowhere.
type VersionSummaryResult =
  OwnedResult<{ summary: string }> | { summary: null; ranOn?: never };

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createVersionSummarize = (
  completionDeps: VersionSummaryCompletionDeps = customerCompletionDeps,
) =>
  createSafeHandler(
    config,
    async function* ({
      orgAIConfigStatus,
      modelAdmission,
      safeDb,
      workspaceId,
      params,
      session,
      user,
      orgAIConfig,
      managedAIResidency,
    }) {
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }

      const organizationId = session.activeOrganizationId;

      const sources = yield* loadEntityVersionDiffSources({
        safeDb,
        workspaceId,
        organizationId,
        entityId: params.entityId,
        versionId: params.versionId,
      });

      const segments = buildLineDiffSegments(
        sources.prevText,
        sources.currentText,
      );

      // Identical versions: nothing to summarize, skip the model call.
      let summarized: VersionSummaryResult = { summary: null };
      if (segments.length > 0) {
        const aiAnalytics = createTanStackAIAnalyticsCallbacks({
          dataClass: "customer",
          usageMetering: {
            actionType: "chat",
            organizationId,
            safeDb,
            serviceTier: "standard",
            userId: user.id,
            workspaceId,
          },
          feature: "entities.version_summary",
          modelTask: "short-text",
          orgAIConfig,
          modelTier: configuredModelAdmission({ modelAdmission }).modelTier,
          properties: { organization_id: organizationId },
          traceId: Bun.randomUUIDv7(),
        });

        summarized = yield* Result.await(
          Result.tryPromise({
            try: async () =>
              await summarizeVersionDiff({
                completion: completionDeps(safeDb),
                admission: configuredModelAdmission({ modelAdmission }),
                diffText: diffSegmentsToText(segments),
                orgAIConfig,
                managedAIResidency,
                organizationId,
                aiAnalytics,
              }).then(({ summary, execution }) => ({
                summary,
                ranOn: ranOnOf(execution),
              })),
            catch: (cause) => {
              aiAnalytics.captureError(cause);
              return new HandlerError({
                status: 500,
                message: "Failed to summarize version changes",
                cause,
              });
            },
          }),
        );
      }

      return Result.ok(summarized);
    },
  );

export default createVersionSummarize();
