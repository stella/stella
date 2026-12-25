import { Result } from "better-result";

import type { FieldMeta } from "@stll/docx-engine/types";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { resolveCaching } from "@/api/lib/ai-config";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import {
  type MemberCallsDeps,
  openMemberCalls,
} from "@/api/lib/ai-execution/member-action";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  authorizeHandlerUsage,
  ownedActionMetering,
} from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { CONDITION_DECISION_ID } from "@/api/lib/docx/ai-condition-question";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createModelActionAdmitter,
  modelActionRefusal,
} from "@/api/lib/rate-limit/model-action-admission";
import {
  decideTemplateConditions,
  type TemplateConditionDecisions,
} from "@/api/lib/templates/template-decide-conditions";

/** The form asks between keystrokes; a slower cloud answer is stale by then. */
const CLOUD_PREVIEW_TIMEOUT_MS = 10_000;
/**
 * A coding agent takes longer than a cloud model. The person sees the answer
 * late rather than never; their next change cancels the question.
 */
const COMPUTER_PREVIEW_TIMEOUT_MS = 20_000;

export type MemberConditionPreviewSeams = {
  authorizeUsage?: typeof authorizeHandlerUsage | undefined;
  createAdmitter?: typeof createModelActionAdmitter | undefined;
  decideConditions?: typeof decideTemplateConditions | undefined;
  completionDeps?: ((safeDb: SafeDb) => MemberCallsDeps) | undefined;
};

type MemberConditionPreviewOptions = MemberConditionPreviewSeams & {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  templateId: SafeId<"template">;
  getOrgAISettings: () => Promise<Readonly<OrgSettingsForAuth>>;
  fields: readonly FieldMeta[];
  values: Record<string, unknown>;
  abortSignal: AbortSignal;
};

/**
 * Decide a template's AI conditions before it is filled, for the form and for
 * agents alike: usage and admission of one `templates.fill` action, then every
 * open condition in one call, in the cloud or on the member's computer.
 */
export const previewMemberConditions = async ({
  abortSignal,
  authorizeUsage = authorizeHandlerUsage,
  completionDeps = customerCompletionDeps,
  createAdmitter = createModelActionAdmitter,
  decideConditions = decideTemplateConditions,
  fields,
  getOrgAISettings,
  organizationId,
  safeDb,
  scopedDb,
  templateId,
  userId,
  values,
}: MemberConditionPreviewOptions): Promise<
  Result<TemplateConditionDecisions, HandlerError>
> => {
  const settings = aiWorkSettings(await getOrgAISettings());
  const { managedAIResidency, orgAIConfig, orgAIConfigStatus } = settings;
  const { calls, refusal } = await openMemberCalls({
    actionKind: "templates.fill",
    completionDeps,
    mode: "request",
    organizationId,
    reads: null,
    safeDb,
    settings,
    task: "classify",
    userId,
  });
  if (refusal !== null && orgAIConfigStatus !== ORG_AI_CONFIG_STATUS.ok) {
    return Result.err(refusal);
  }
  const authorization = await authorizeUsage({
    metering: ownedActionMetering({
      metering: { actionType: "chat", modelTask: "classify" },
      orgAIConfig,
      orgAIConfigStatus,
      storedChat: null,
    }),
    organizationId,
    orgAIConfig,
    workspaceId: null,
    userId,
    safeDb,
  });
  if (Result.isError(authorization)) {
    return Result.err(authorization.error);
  }
  return await authorization.value.execute(async () => {
    const admit = createAdmitter({
      organizationId,
      userId,
      organizationStateDb: scopedDb,
      actionKind: "templates.fill",
    });
    const admitted = await admit(async ({ signal, admission }) => {
      const usageMetering = {
        actionType: "chat" as const,
        organizationId,
        safeDb,
        serviceTier: "standard" as const,
        userId,
        workspaceId: null,
      };
      return await calls.run(async ({ cloudAnswers, deps, place }) => {
        const deadlineMs = cloudAnswers
          ? CLOUD_PREVIEW_TIMEOUT_MS
          : COMPUTER_PREVIEW_TIMEOUT_MS;
        if (cloudAnswers) {
          // The cloud answers within the seconds a computer would only
          // begin in, so a preview does not spend them there first.
          deps.session?.stop({ type: "timed_out" });
        }
        return await decideConditions({
          fields,
          values,
          orgAIConfig,
          skillContext: { organizationId, userId, safeDb },
          abortSignal: AbortSignal.any([
            abortSignal,
            signal,
            AbortSignal.timeout(deadlineMs),
          ]),
          timeoutMs: deadlineMs,
          generation: {
            // A deployment with a decision model alone asks it still.
            completion:
              refusal === null ? { ...deps, ...place } : CONDITION_DECISION_ID,
            dataClass: "customer",
            userId,
            orgAIConfig,
            managedAIResidency,
            organizationId,
            admission,
            tenantWorkspaceIds: [],
            task: "classify",
            serviceTier: "standard",
            caching: resolveCaching({
              promptCachingEnabled: false,
              task: "classify",
              scopeKey: templateId,
            }),
            prompt: "Decide the template conditions from the supplied values.",
            analytics: createTanStackAIAnalyticsCallbacks({
              dataClass: "customer",
              feature: "templates.preview-conditions",
              modelTask: "classify",
              orgAIConfig,
              modelTier: admission.modelTier,
              organizationId,
              traceId: Bun.randomUUIDv7(),
              usageMetering,
            }),
          },
          usageMetering: { ...usageMetering, callId: Bun.randomUUIDv7() },
        });
      });
    });
    if (Result.isError(admitted)) {
      return Result.err(modelActionRefusal(admitted.error));
    }
    const decided = admitted.value;
    if (Result.isOk(decided)) {
      return Result.ok(decided.value);
    }
    if (decided.error instanceof ActionUnavailableError) {
      return Result.err(decided.error);
    }
    throw decided.error;
  });
};
