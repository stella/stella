/**
 * The AI wiring every template-fill entry point hands to the fill service: a
 * usage preflight and a collaborator builder over one lazily-loaded org AI
 * config. The service invokes both only when the manifest declares an AI
 * field, so a deterministic fill neither reads the config nor spends quota.
 * Lives in `lib/templates` (not an endpoint module) so every route — and the
 * lib-level fill logic each route wraps — can depend on it without an
 * endpoint-module-to-endpoint-module import.
 */

import { Result } from "better-result";

import type { PermissionInput } from "@stll/permissions";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { loadOrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { customerCompletionDeps } from "@/api/lib/ai-execution/customer-completion";
import {
  type MemberCalls,
  type MemberCallsDeps,
  openMemberCalls,
} from "@/api/lib/ai-execution/member-action";
import { aiWorkSettings } from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import {
  authorizeHandlerUsage,
  ownedActionMetering,
} from "@/api/lib/api-handlers";
import type { MemberCaller } from "@/api/lib/auth/member-caller";
import type { SafeId } from "@/api/lib/branded-types";
import {
  buildAiConditionDecider,
  buildAiFieldGenerator,
  buildAiOccurrenceAdapter,
} from "@/api/lib/docx/ai-field-generator";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import {
  authorizeOperation,
  snapshotOperationInput,
} from "@/api/lib/proofs/checked-transaction";
import {
  type AdmittedModelAction,
  createModelActionAdmitter,
  type ModelActionAdmitter,
  modelActionRefusal,
} from "@/api/lib/rate-limit/model-action-admission";

import type {
  AiFillAdmission,
  AiFillCollaborators,
} from "./template-fill-service";

type RunAdmittedAiFillOptions<TRejection, T> = {
  admitModelAction: ModelActionAdmitter;
  /** Runs before admission draws an action; a rejection refuses the fill. */
  preflight: () => Promise<TRejection | null>;
  /** Builds the collaborators on the admitted action's proof and signal. */
  collaborators: (
    admitted: AdmittedModelAction,
  ) => AiFillCollaborators | Promise<AiFillCollaborators>;
  fill: (collaborators: AiFillCollaborators) => Promise<T>;
};

/**
 * The {@link AiFillAdmission} every admitting fill caller runs: the usage
 * preflight, then the whole fill inside one admitted action, so the action is
 * held until the fill's last model call settles. A failure inside the fill
 * propagates as the fill's own; only a failure to admit is a refusal.
 */
const TEMPLATE_FILL_USAGE_ALLOWED = "TemplateFillUsageAllowed";

export const runAdmittedAiFill = async <TRejection, T>(
  options: RunAdmittedAiFillOptions<TRejection, T>,
): Promise<
  | { type: "refused"; rejection: TRejection | HandlerError<403 | 429 | 503> }
  | { type: "admitted"; value: T }
> => {
  const authorization = await authorizeOperation({
    kind: TEMPLATE_FILL_USAGE_ALLOWED,
    input: options,
    check: async (input) => {
      const rejection = await input.preflight();
      return rejection === null ? Result.ok(undefined) : Result.err(rejection);
    },
  });
  if (Result.isError(authorization)) {
    return { type: "refused", rejection: authorization.error };
  }
  return await authorization.value.execute(async ({ proof }) => {
    const { admitModelAction, collaborators, fill } = proof.input.value;
    const filling: { promise: Promise<T> | null } = { promise: null };
    const admitted = await admitModelAction(async (action) => {
      filling.promise = (async () => await fill(await collaborators(action)))();
      return await filling.promise;
    });
    if (Result.isOk(admitted)) {
      return { type: "admitted" as const, value: admitted.value };
    }
    if (filling.promise !== null) {
      // A fill failure propagates as its own failure, rather than admission refusal.
      return { type: "admitted" as const, value: await filling.promise };
    }
    return {
      type: "refused" as const,
      rejection: modelActionRefusal(admitted.error),
    };
  });
};

type TemplateFillAiWiringArgs = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  /** The matter the document is filled for; null for a fill outside any. */
  workspaceId?: SafeId<"workspace"> | null | undefined;
  /** Analytics feature label: the download/upload fill routes bill as
   *  `templates.fill`, the live preview as `templates.fill_preview`. */
  feature: "templates.fill" | "templates.fill_preview";
  /** The template's declared languages, so the aiAdapt rewriter conjugates in
   *  them. Absent for a raw upload, which has no stored template row. */
  documentLanguages?: readonly string[] | undefined;
  /** Whether a skill an instruction links is applied; it stays plain text in
   *  an entry point that offers none. */
  linkedSkills?: "applied" | "plain-text" | undefined;
  /** The caller's own cancellation or deadline for the whole fill. */
  operationSignal?: AbortSignal | undefined;
  /** The request's own settings read, where it has one. */
  getOrgAISettings?: MemberCaller["getOrgAISettings"] | undefined;
  /** Admission seam; ordinary callers draw a `templates.fill` action. */
  admitModelAction?: ModelActionAdmitter | undefined;
  /** The AI action owner's collaborators; the running service's when omitted. */
  completionDeps?: ((safeDb: SafeDb) => MemberCallsDeps) | undefined;
};

type TemplateFillAiWiring = {
  aiFill: AiFillAdmission<HandlerError>;
  /** Where the fill's AI work ran; null before any of it, or with none. */
  ranOn: MemberCalls["ranOn"];
};

/** Kept of a fill's request for converting the document and storing it. */
const FILL_DOCUMENT_MS = 7000;

/**
 * The `operationSignal` of a fill that answers one web request: its model
 * work, on the member's computer and in the cloud together, has the request's
 * time but for what the document needs after it. What is not written when it
 * ends is named in the result; a client that has gone ends it at once.
 */
export const webFillSignal = (budget: RequestBudget): AbortSignal => {
  const left = budget.remaining(FILL_DOCUMENT_MS);
  return Result.isError(left)
    ? AbortSignal.abort(left.error)
    : AbortSignal.any([
        budget.signal,
        AbortSignal.timeout(left.value - FILL_DOCUMENT_MS),
      ]);
};

/** What a member needs in a matter whose data a fill reads for a model. */
const FILL_READS_PERMISSIONS = {
  workspace: ["read"],
  template: ["use"],
} as const satisfies PermissionInput;

/**
 * Build the AI admission the fill service takes: whether anything can write
 * its fields (the member's computer or a cloud model), the usage preflight of
 * what the cloud may spend, then the fill's model work inside one admitted
 * `templates.fill` action, held until that work settles. The service calls it
 * only when the template declares an AI field.
 */
export const buildTemplateFillAiWiring = (
  options: TemplateFillAiWiringArgs,
): TemplateFillAiWiring => {
  const {
    organizationId,
    userId,
    safeDb,
    scopedDb,
    workspaceId = null,
    feature,
    documentLanguages,
    linkedSkills = "applied",
    operationSignal,
    getOrgAISettings = async () =>
      await scopedDb(
        async (tx) =>
          await loadOrgSettingsForAuth(tx, { organizationId, userId }),
      ),
    admitModelAction = createModelActionAdmitter({
      organizationId,
      userId,
      organizationStateDb: scopedDb,
      actionKind: "templates.fill",
    }),
    completionDeps = customerCompletionDeps,
  } = snapshotOperationInput(options);
  const opened: { calls: MemberCalls | null } = { calls: null };
  return {
    ranOn: () => opened.calls?.ranOn() ?? null,
    aiFill: async (fill) => {
      const settings = snapshotOperationInput(
        aiWorkSettings(await getOrgAISettings()),
      );
      const { managedAIResidency, orgAIConfig, orgAIConfigStatus } = settings;
      const { calls, refusal } = await openMemberCalls({
        actionKind: "templates.fill",
        completionDeps,
        mode: "request",
        organizationId,
        reads:
          workspaceId === null
            ? null
            : {
                workspaceIds: [workspaceId],
                permissions: FILL_READS_PERMISSIONS,
              },
        safeDb,
        settings,
        task: "short-text",
        userId,
      });
      opened.calls = calls;
      // A deployment that runs without AI still fills everything else: each
      // AI field is then named with this reason.
      if (refusal !== null && orgAIConfigStatus !== ORG_AI_CONFIG_STATUS.ok) {
        return { type: "refused", rejection: refusal };
      }
      return await runAdmittedAiFill({
        admitModelAction,
        preflight: async () => {
          const authorization = await authorizeHandlerUsage({
            metering: ownedActionMetering({
              metering: { actionType: "chat", modelTask: "short-text" },
              orgAIConfig,
              orgAIConfigStatus,
              storedChat: null,
            }),
            organizationId,
            orgAIConfig,
            workspaceId,
            userId,
            safeDb,
          });
          if (Result.isError(authorization)) {
            return authorization.error;
          }
          return await authorization.value.execute(() => null);
        },
        collaborators: ({ signal, admission }) => {
          const shared = {
            admission,
            calls,
            operationSignal:
              operationSignal === undefined
                ? signal
                : AbortSignal.any([operationSignal, signal]),
            orgAIConfig,
            managedAIResidency,
            organizationId,
            skillContext:
              linkedSkills === "applied"
                ? { organizationId, safeDb, userId }
                : undefined,
            aiAnalytics: createTanStackAIAnalyticsCallbacks({
              dataClass: "customer",
              usageMetering: {
                actionType: "chat",
                organizationId,
                safeDb,
                serviceTier: "standard",
                userId,
                workspaceId,
              },
              feature,
              modelTask: "short-text",
              orgAIConfig,
              modelTier: admission.modelTier,
              properties: { organization_id: organizationId },
              traceId: Bun.randomUUIDv7(),
            }),
            tenantWorkspaceIds: workspaceId === null ? [] : [workspaceId],
          };
          return {
            generateAiValue: buildAiFieldGenerator(shared),
            decideAiCondition: buildAiConditionDecider(shared),
            adaptAiValue: buildAiOccurrenceAdapter(
              documentLanguages === undefined
                ? shared
                : { ...shared, documentLanguages },
            ),
          };
        },
        fill,
      });
    },
  };
};
