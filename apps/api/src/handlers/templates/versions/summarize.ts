import { Result } from "better-result";
import * as v from "valibot";

import type { OwnedResult } from "@stll/api-contract/ai-execution";

import type { VersionSummaryCompletionDeps } from "@/api/lib/ai-change-summary";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { summarizeVersionChange } from "@/api/lib/entity-versions/version-change-summary";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { loadTemplateVersionDiffSources } from "../versions";

const templateVersionSummarizeParamsSchema = v.object({
  templateId: resourceIdSchema("template"),
  versionId: resourceIdSchema("templateVersion"),
});

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "versions.summarize" },
  contentDelivery: {
    type: "none",
    reason:
      "Processes template content and returns parsed data or saved-document metadata rather than stored-file bytes.",
  },
  description:
    "Summarize in prose what changed in one template version compared with " +
    "its predecessor, over the same diff templates.versions.diff returns. " +
    "Returns summary null when the two are identical, skipping the model " +
    "call. Consumes AI usage.",
  permissions: { workspace: ["read"], chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: noResourceSetUpdates(
    "The summary goes back to the caller and nothing is stored.",
  ),
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: true,
  },
  access: "write",
  params: templateVersionSummarizeParamsSchema,
  requiresUsage: { actionType: "chat", modelTask: "short-text" },
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
} satisfies HandlerConfig;

/**
 * AI summary of what changed in a template version compared to its
 * predecessor. Both versions are resolved server-side from the IDs
 * after the ownership check; the client never supplies diff text.
 * Returns `summary: null` when the versions are identical.
 */
// A written summary says where it ran; identical versions ran nowhere.
type VersionSummaryResult =
  OwnedResult<{ summary: string }> | { summary: null; ranOn?: never };

/**
 * The handler, with where its completion runs supplied: the running service
 * passes `customerCompletionDeps`; a proof passes a fake computer.
 */
export const createTemplateVersionSummarize = (
  completionDeps: VersionSummaryCompletionDeps = customerCompletionDeps,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      modelAdmission,
      request,
      scopedDb,
      session,
      params,
      safeDb,
      user,
      getOrgAISettings,
    }) {
      const budget = createRequestBudget({
        workMs: REQUEST_WORK_LIMIT_MS,
        signal: request.signal,
      });
      const { managedAIResidency, orgAIConfig, orgAIConfigStatus } =
        aiWorkSettings(await getOrgAISettings());

      const organizationId = session.activeOrganizationId;

      const sources = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await loadTemplateVersionDiffSources({
              scopedDb,
              organizationId,
              templateId: params.templateId,
              versionId: params.versionId,
              budget,
            }),
          catch: (cause) =>
            docxParserRefusalHandlerError(cause) ??
            budget.explain(
              new HandlerError({
                status: 500,
                message: "Failed to compute version diff",
                cause,
              }),
            ),
        }),
      );

      if (sources.type === "not-found") {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Version not found",
          }),
        );
      }
      if (sources.type === "unreadable") {
        return Result.err(sources.error);
      }

      const summarized = yield* Result.await(
        summarizeVersionChange({
          completion: completionDeps(safeDb),
          admission: configuredModelAdmission({ modelAdmission }),
          prevText: sources.prevText,
          currentText: sources.currentText,
          feature: "templates.version_summary",
          orgAIConfig,
          orgAIConfigStatus,
          managedAIResidency,
          organizationId,
          safeDb,
          userId: user.id,
          workspaceId: null,
          budget,
        }),
      );

      return Result.ok<VersionSummaryResult>(summarized ?? { summary: null });
    },
  );

export default createTemplateVersionSummarize();
