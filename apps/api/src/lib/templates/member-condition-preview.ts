import { Result } from "better-result";

import type { FieldMeta } from "@stll/docx-engine/types";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { resolveCaching } from "@/api/lib/ai-config";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { actionComputerSide } from "@/api/lib/ai-execution/action-place";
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
import {
  CONDITION_DECISION_ID,
  conditionPlace,
} from "@/api/lib/docx/ai-condition-question";
import type { TemplateSkillAccess } from "@/api/lib/docx/ai-skill-tools";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createModelActionAdmitter,
  modelActionRefusal,
} from "@/api/lib/rate-limit/model-action-admission";
import {
  decideTemplateConditions,
  openTemplateConditions,
  type TemplateConditionDecisions,
} from "@/api/lib/templates/template-decide-conditions";
import { noMatter } from "@/api/lib/usage/usage-attribution";

/** The form asks between keystrokes; a slower answer is stale by then. */
const PREVIEW_TIMEOUT_MS = 10_000;

export type MemberConditionPreviewSeams = {
  authorizeUsage?: typeof authorizeHandlerUsage | undefined;
  createAdmitter?: typeof createModelActionAdmitter | undefined;
  decideConditions?: typeof decideTemplateConditions | undefined;
  completionDeps?: ((safeDb: SafeDb) => MemberCallsDeps) | undefined;
};

type MemberConditionPreviewOptions = MemberConditionPreviewSeams & {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  templateSkills: TemplateSkillAccess;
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
 * open condition in one call.
 *
 * Only where the fill would ask the cloud too. A condition the member's
 * computer decides stays open until then: a preview from another model could
 * say the opposite of the document, and would send the entered values there.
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
  templateSkills,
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
  const side = await actionComputerSide(completionDeps(safeDb), {
    actionKind: "templates.fill",
    organizationId,
    userId,
  });
  if (conditionPlace(side) !== "cloud") {
    return Result.ok(openTemplateConditions({ fields, values }));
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
        workspaceId: noMatter("organization"),
      };
      const previewSignal = AbortSignal.any([
        abortSignal,
        signal,
        AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
      ]);
      return await calls.run({
        signal: previewSignal,
        call: async ({ deps, place }) => {
          // A computer that got ready since is the fill's, not the preview's.
          deps.session.stop({ type: "timed_out" });
          return await decideConditions({
            fields,
            values,
            orgAIConfig,
            skillContext: { ...templateSkills, organizationId, userId, safeDb },
            timeoutMs: PREVIEW_TIMEOUT_MS,
            abortSignal: previewSignal,
            generation: {
              // A deployment with a decision model alone asks it still.
              completion:
                refusal === null
                  ? { ...deps, ...place }
                  : CONDITION_DECISION_ID,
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
              prompt:
                "Decide the template conditions from the supplied values.",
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
        },
      });
    });
    if (Result.isError(admitted)) {
      return Result.err(modelActionRefusal(admitted.error));
    }
    return admitted.value;
  });
};
