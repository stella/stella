import { panic, Result } from "better-result";
import type * as v from "valibot";

import type { ModelTask } from "@stll/ai-catalog";
import type { OwnedResult } from "@stll/api-contract/ai-execution";
import type { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";
import type { PermissionInput } from "@stll/permissions";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { UsageServiceTier } from "@/api/db/schema";
import { resolveCaching } from "@/api/lib/ai-config";
import { aiHandlerError } from "@/api/lib/ai-error";
import {
  actionComputerSide,
  refusalBeforeStart,
} from "@/api/lib/ai-execution/action-place";
import {
  completionDepsOfRequest,
  type CustomerObjectDeps,
  generateCustomerObject,
  ranOnOf,
} from "@/api/lib/ai-execution/customer-completion";
import {
  type AIWorkSettings,
  aiWorkSettings,
} from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { MemberCaller } from "@/api/lib/auth/member-caller";
import type { SafeId } from "@/api/lib/branded-types";
import { readableMattersOfMember } from "@/api/lib/db/member-authority";
import type { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { ModelDeadlineExceededError } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";

type OpenMemberActionOptions = {
  /** The request's time, which the answer has the rest of. */
  budget: RequestBudget;
  actionKind: (typeof OWNED_COMPLETION_KINDS)[number];
  task: ModelTask;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  safeDb: SafeDb;
  getOrgAISettings: MemberCaller["getOrgAISettings"];
  completionDeps: (safeDb: SafeDb) => CustomerObjectDeps;
};

type MattersRead = {
  workspaceIds: readonly SafeId<"workspace">[];
  permissions: PermissionInput;
};

type MemberObjectOptions<TSchema extends v.GenericSchema> = {
  admission: ModelDispatchAdmission;
  /** The feature name its telemetry is recorded under. */
  feature: string;
  /** The one matter the action works in; null for one outside any matter. */
  workspaceId: SafeId<"workspace"> | null;
  /**
   * The matters whose content the prompt carries, and what the member needs
   * there: their access is read again right before the call. Null for a prompt
   * that carries nothing of a matter.
   */
  reads: MattersRead | null;
  /** What a cached prompt is kept under, where the organization caches; null for none. */
  cacheScopeKey: string | null;
  system: string;
  prompt: string;
  outputSchema: TSchema;
  maxOutputTokens?: number;
  serviceTier: UsageServiceTier;
  properties?: Record<string, string>;
  /** What the member reads when the failure has no reason of its own. */
  fallback: Parameters<typeof aiHandlerError>[1];
};

type MemberAction = {
  settings: AIWorkSettings;
  /**
   * Choose the member's computer now and keep the choice for the answer: for a
   * handler about to ask for other AI work that would take its places there.
   */
  keepComputer: () => Promise<void>;
  generateObject: <TSchema extends v.GenericSchema>(
    options: MemberObjectOptions<TSchema>,
  ) => Promise<
    Result<
      OwnedResult<{ object: v.InferOutput<TSchema> }>,
      HandlerError | SafeDbError
    >
  >;
};

/**
 * Open an action a member waits for, answered from text and outside any stored
 * chat. It is refused here, before the handler does work of its own, when
 * nothing can run it: the member has no seat, or neither a cloud model nor
 * their computer takes it. No organization key is needed for the computer.
 *
 * The answer has what is left of the request's time, so what the handler reads
 * first comes out of it, and a reason still gets out before the load balancer
 * ends the request.
 */
export const openMemberAction = async ({
  budget,
  actionKind,
  task,
  organizationId,
  userId,
  safeDb,
  getOrgAISettings,
  completionDeps,
}: OpenMemberActionOptions): Promise<
  Result<MemberAction, ActionUnavailableError>
> => {
  const deps = completionDepsOfRequest(completionDeps)(safeDb);
  const settings = aiWorkSettings(await getOrgAISettings());
  const { managedAIResidency, orgAIConfig, orgAIConfigStatus } = settings;
  const cloud = {
    dataClass: "customer",
    orgAIConfig,
    orgAIConfigStatus,
    storedChat: null,
    task,
  } as const;
  const refusal = await refusalBeforeStart(deps, {
    ...cloud,
    actionKind,
    organizationId,
    userId,
  });
  if (refusal !== null) {
    return Result.err(refusal);
  }

  const keepComputer = async () => {
    await actionComputerSide(deps, { actionKind, organizationId, userId });
  };

  const generateObject: MemberAction["generateObject"] = async <
    TSchema extends v.GenericSchema,
  >({
    admission,
    feature,
    workspaceId,
    reads,
    cacheScopeKey,
    system,
    prompt,
    outputSchema,
    maxOutputTokens,
    serviceTier,
    properties,
    fallback,
  }: MemberObjectOptions<TSchema>) => {
    if (admission.actionKind !== actionKind) {
      return panic("An action generates on the admission of another");
    }
    const analytics = createTanStackAIAnalyticsCallbacks({
      dataClass: "customer",
      usageMetering: {
        actionType: "chat",
        organizationId,
        safeDb,
        serviceTier,
        userId,
        workspaceId,
      },
      feature,
      modelTask: task,
      orgAIConfig,
      modelTier: admission.modelTier,
      properties: { ...properties, organization_id: organizationId },
      traceId: Bun.randomUUIDv7(),
    });
    if (reads !== null) {
      const access = await requireMattersReadable({
        ...reads,
        organizationId,
        safeDb,
        userId,
      });
      if (Result.isError(access)) {
        return Result.err(access.error);
      }
    }
    const refused = (cause: unknown) => {
      analytics.captureError(cause);
      return aiHandlerError(cause, fallback);
    };
    const left = budget.remaining();
    if (Result.isError(left)) {
      return Result.err(
        refused(new ModelDeadlineExceededError({ deadlineMs: undefined })),
      );
    }
    const generated = await Result.tryPromise({
      try: async () =>
        await generateCustomerObject(
          {
            ...cloud,
            userId,
            admission,
            managedAIResidency,
            organizationId,
            tenantWorkspaceIds: workspaceId === null ? [] : [workspaceId],
            analytics,
            caching: resolveCaching({
              promptCachingEnabled:
                cacheScopeKey !== null && settings.promptCachingEnabled,
              task,
              scopeKey: cacheScopeKey,
            }),
            system,
            prompt,
            outputSchema,
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
            deadlineMs: left.value,
            serviceTier,
          },
          deps,
        ),
      catch: refused,
    });
    return generated.map(({ object, execution }) => ({
      object,
      ranOn: ranOnOf(execution),
    }));
  };
  return Result.ok({ settings, keepComputer, generateObject });
};

type RequireMattersReadableOptions = MattersRead &
  Pick<OpenMemberActionOptions, "organizationId" | "safeDb" | "userId">;

/**
 * Preparing the prompt takes time: a role or matter access lost since keeps
 * what was read there from leaving stella.
 */
const requireMattersReadable = async ({
  organizationId,
  permissions,
  safeDb,
  userId,
  workspaceIds,
}: RequireMattersReadableOptions): Promise<
  Result<void, HandlerError | SafeDbError>
> => {
  const readable = await safeDb(
    async (tx) =>
      await readableMattersOfMember({
        db: tx,
        organizationId,
        permissions,
        userId,
        workspaceIds,
      }),
  );
  if (Result.isError(readable)) {
    return Result.err(readable.error);
  }
  return workspaceIds.every((id) => readable.value.has(id))
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message:
            "You no longer have access to a matter this reads. Reload the " +
            "page, then try again.",
        }),
      );
};
