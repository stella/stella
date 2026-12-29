import { Result } from "better-result";

import type { OutlookAIDraftResponse } from "@stll/api-contract/outlook-ai";

import { resolveEmailWorkspace } from "@/api/handlers/ai/email-workspace";
import { resolveCaching } from "@/api/lib/ai-config";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { createRequestBudget } from "@/api/lib/load/request-budget";
import {
  REQUEST_WORK_LIMIT_MS,
  requestTimeoutFor,
} from "@/api/lib/load/request-time-limits";
import { noMatter } from "@/api/lib/usage/usage-attribution";

import {
  buildEmailDraftMessage,
  EMAIL_DRAFT_SYSTEM_PROMPT,
  EMAIL_GENERATION_TASK,
  type EmailCompletionDeps,
  generateEmailText,
} from "./email-generation";
import { loadEmailSkill, recordEmailSkillUse } from "./email-skill";
import { draftEmailBodySchema } from "./schema";

const DRAFT_MAX_OUTPUT_TOKENS = 2048;

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "email.draft-reply" },
  permissions: { chat: ["create"], workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(REQUEST_WORK_LIMIT_MS),
  // The Outlook add-in's reply composer; agents write mail through their own
  // tools.
  mcp: { type: "internal", reason: "native_tool_ui" },
  body: draftEmailBodySchema,
  requiresUsage: { actionType: "chat", modelTask: EMAIL_GENERATION_TASK },
  aggregateMutation: {
    type: "independent",
    reason:
      "Generates a draft and records usage and any skill read independently, with no cross-row invariant.",
  },
} satisfies HandlerConfig;

/**
 * A plain-text reply body for the email in the request, written to the
 * user's reply instruction and optional skill. The add-in inserts the draft.
 */
export const createDraftEmail = (completionDeps?: EmailCompletionDeps) =>
  createSafeRootHandler(
    config,
    async function* ({
      actionSignal,
      body,
      getWorkspaceAccess,
      modelAdmission,
      recordAuditEvent,
      request,
      safeDb,
      session,
      user,
      getOrgAISettings,
    }) {
      const budget = createRequestBudget({
        workMs: REQUEST_WORK_LIMIT_MS,
        signal: request.signal,
      });
      const {
        managedAIResidency,
        orgAIConfig,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = aiWorkSettings(await getOrgAISettings());

      const organizationId = session.activeOrganizationId;
      const workspaceId = yield* resolveEmailWorkspace(
        body,
        getWorkspaceAccess,
      );
      const skill = yield* Result.await(
        loadEmailSkill({
          organizationId,
          recordAuditEvent,
          safeDb,
          selectionId: body.skill,
          userId: user.id,
          workspaceId,
        }),
      );
      const admission = configuredModelAdmission({ modelAdmission });
      const { text: draft, ranOn } = yield* Result.await(
        generateEmailText({
          completion: (completionDeps ?? customerCompletionDeps)(safeDb),
          request: {
            system: EMAIL_DRAFT_SYSTEM_PROMPT,
            message: buildEmailDraftMessage(body, skill),
            maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
            failureMessage: "Could not draft the email. Please try again.",
          },
          admission,
          organizationId,
          userId: user.id,
          orgAIConfig,
          orgAIConfigStatus,
          managedAIResidency,
          caching: resolveCaching({
            promptCachingEnabled,
            task: EMAIL_GENERATION_TASK,
            scopeKey: null,
          }),
          analytics: createTanStackAIAnalyticsCallbacks({
            dataClass: "customer",
            usageMetering: {
              actionType: "chat",
              organizationId,
              safeDb,
              serviceTier: "standard",
              userId: user.id,
              workspaceId: workspaceId ?? noMatter("unscoped_request"),
            },
            feature: "email.draft_reply",
            modelTask: EMAIL_GENERATION_TASK,
            orgAIConfig,
            modelTier: admission.modelTier,
            properties: { organization_id: organizationId },
            traceId: Bun.randomUUIDv7(),
          }),
          abortSignal: actionSignal ?? request.signal,
          deadlineMs: yield* budget.remaining(),
          tenantWorkspaceIds: workspaceId === null ? [] : [workspaceId],
        }),
      );

      yield* Result.await(
        budget.finish(
          async () =>
            await recordEmailSkillUse({
              organizationId,
              safeDb,
              skill,
              userId: user.id,
            }),
        ),
      );

      return Result.ok({
        draft,
        ranOn,
      } satisfies OutlookAIDraftResponse);
    },
  );

export default createDraftEmail();
