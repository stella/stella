import { panic, Result } from "better-result";
import type * as v from "valibot";

import type { ModelTask } from "@stll/ai-catalog";
import type { OwnedResult } from "@stll/api-contract/ai-execution";
import type { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";
import { CHAT_LOCAL_RUN_REFUSAL } from "@stll/api-contract/refusal-constants";
import type { PermissionInput } from "@stll/permissions";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { UsageServiceTier } from "@/api/db/schema";
import { resolveCaching } from "@/api/lib/ai-config";
import { aiHandlerError } from "@/api/lib/ai-error";
import {
  accessGapOf,
  actionComputerSide,
  type CallCloudOptions,
  cloudSideOfCall,
  type ComputerGap,
  refusalBeforeStart,
} from "@/api/lib/ai-execution/action-place";
import {
  completionDepsOfRequest,
  createCompletionSession,
  type CustomerCompletionDeps,
  type CustomerObjectDeps,
  type CustomerTextDeps,
  generateCustomerObject,
  ranOnOf,
  refusedOr,
  REQUEST_ANSWER_MS,
} from "@/api/lib/ai-execution/customer-completion";
import {
  type AIWorkSettings,
  aiWorkSettings,
} from "@/api/lib/ai-execution/member-ai-access";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { MemberCaller } from "@/api/lib/auth/member-caller";
import type { SafeId } from "@/api/lib/branded-types";
import { readableMattersOfMember } from "@/api/lib/db/member-authority";
import {
  type ActionUnavailableError,
  refusedByCloud,
} from "@/api/lib/errors/action-unavailable-error";
import { ModelDeadlineExceededError } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";

export type OpenMemberActionOptions = {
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
 * The time for the answer runs from here, so what the handler reads first
 * comes out of it, and a reason still gets out before the load balancer ends
 * the request.
 */
export const openMemberAction = async ({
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
  const answerBy = deps.now() + REQUEST_ANSWER_MS;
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
    const deadlineMs = Math.floor(answerBy - deps.now());
    if (deadlineMs <= 0) {
      return Result.err(
        refused(
          new ModelDeadlineExceededError({ deadlineMs: REQUEST_ANSWER_MS }),
        ),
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
            deadlineMs,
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

/**
 * How long the calls of one request may use the member's computer. What the
 * request still does with the answers comes after them, and all of it ends
 * before the load balancer does.
 */
const REQUEST_COMPUTER_MS = 45_000;
/**
 * The same where a cloud model stands behind the computer: the calls left
 * over then still have time there.
 */
const REQUEST_COMPUTER_BEFORE_CLOUD_MS = 25_000;
/** The most one call of a request waits for the computer before the cloud. */
const COMPUTER_BEFORE_CLOUD_MS = 20_000;
/** Less than this leaves a computer no time to answer. */
const MIN_COMPUTER_ANSWER_MS = 3000;
/** How long one call of background work waits for the computer, its queue there included. */
const BACKGROUND_ANSWER_MS = 5 * 60_000;

/** How the calls of one action share the member's time and place. */
type MemberCallsMode =
  /** A request waits: the calls share its time, and each takes what it can. */
  | "request"
  /**
   * Nobody waits: a result comes from one place. The first answer settles it,
   * and a computer that stops ends the whole action.
   */
  | "background";

/** The owner's collaborators, with a cloud generation where a caller names one. */
export type MemberCallsDeps = CustomerCompletionDeps &
  Partial<
    Pick<CustomerTextDeps, "generateText"> &
      Pick<CustomerObjectDeps, "generateObject">
  >;

/** What one call passes to the owner beside its own request. */
export type MemberCall = {
  deps: MemberCallsDeps;
  place: Pick<
    CallCloudOptions,
    "cloudRefusal" | "orgAIConfigStatus" | "storedChat"
  >;
  /** Whether a cloud model may still take this call. */
  cloudAnswers: boolean;
  /** For the computer and the cloud together; undefined for no limit. */
  deadlineMs: number | undefined;
};

/** The model calls of one action, on one computer or in the cloud. */
export type MemberCalls = {
  /**
   * Make one call; its error is the refusal of a call nothing can run. Any
   * other failure rejects, as the owner's does.
   */
  run: <T>(
    call: (options: MemberCall) => Promise<Result<T, ActionUnavailableError>>,
  ) => Promise<Result<T, ActionUnavailableError>>;
  /** Why the last refused call was refused; null while none was. */
  refusal: () => ActionUnavailableError | null;
};

export type OpenMemberCallsOptions = Omit<
  OpenMemberActionOptions,
  "completionDeps" | "getOrgAISettings"
> & {
  settings: AIWorkSettings;
  mode: MemberCallsMode;
  /** The matters the calls read, and what the member needs there; null for none. */
  reads: MattersRead | null;
  completionDeps: (safeDb: SafeDb) => MemberCallsDeps;
};

/** Reads whether a member's computer may still be asked, right before it is. */
const beforeEachRun =
  (
    { readAccess, readSeat }: CustomerCompletionDeps,
    {
      organizationId,
      reads,
      safeDb,
      userId,
    }: Pick<
      OpenMemberCallsOptions,
      "organizationId" | "reads" | "safeDb" | "userId"
    >,
  ) =>
  async (): Promise<Result<ComputerGap | null, HandlerError | SafeDbError>> => {
    const owner = { organizationId, userId };
    const gap = accessGapOf(await readAccess(owner));
    if (gap !== null) {
      return Result.ok(gap);
    }
    const seat = await readSeat(owner);
    if (Result.isError(seat)) {
      return Result.err(refusedByCloud({ type: "barred" }, seat.error));
    }
    if (reads === null) {
      return Result.ok(null);
    }
    const access = await requireMattersReadable({ ...reads, ...owner, safeDb });
    if (Result.isError(access)) {
      return Result.err(
        HandlerError.is(access.error)
          ? refusedByCloud({ type: "barred" }, access.error)
          : access.error,
      );
    }
    return Result.ok(null);
  };

/** What work that began on a computer says once it may not go on there. */
const keptOnComputer = () =>
  new HandlerError({
    code: CHAT_LOCAL_RUN_REFUSAL.unavailable,
    status: 409,
    message:
      "AI on your computer was turned off while this ran there. Start it again.",
  });

/**
 * Open an action that asks a model many times, in a member's request or in
 * work the member started. Its calls share one computer and leave a place
 * there free: a surplus call waits for its turn where no cloud model stands
 * behind the computer, and access is read again right before each run.
 *
 * `refusal` says why nothing can run now, as at every member action. A full
 * computer is no reason, since the calls wait for it.
 */
export const openMemberCalls = async ({
  actionKind,
  completionDeps,
  mode,
  organizationId,
  reads,
  safeDb,
  settings: { orgAIConfig, orgAIConfigStatus },
  task,
  userId,
}: OpenMemberCallsOptions): Promise<{
  calls: MemberCalls;
  refusal: ActionUnavailableError | null;
}> => {
  const base = completionDeps(safeDb);
  const openedAt = base.now();
  const session = createCompletionSession();
  const deps: MemberCallsDeps = {
    ...base,
    session,
    whenBusy: "wait",
    beforeRun: beforeEachRun(base, { organizationId, reads, safeDb, userId }),
  };
  const cloud = {
    dataClass: "customer",
    orgAIConfig,
    orgAIConfigStatus,
    storedChat: null,
    task,
  } as const;
  // Without the session: a computer that is full now is read again later.
  const refused = await refusalBeforeStart(
    { ...base, session: null },
    { ...cloud, actionKind, organizationId, userId },
  );
  const cloudUsable = cloudSideOfCall(base.readCloud, cloud).type === "usable";
  const state: {
    /** Whether a call already settles the place of a background action. */
    placing: boolean;
    refusal: ActionUnavailableError | null;
  } = { placing: false, refusal: null };
  const placed = Promise.withResolvers<undefined>();

  /** Background work whose first answer came from the computer stays there. */
  const pinned = () =>
    mode === "background" && session.ranOn()?.target === "desktop";

  const deadlineOf = (cloudAnswers: boolean): number | undefined => {
    switch (mode) {
      case "background":
        return cloudAnswers ? undefined : BACKGROUND_ANSWER_MS;
      case "request": {
        const left = Math.floor(
          openedAt +
            (cloudAnswers
              ? REQUEST_COMPUTER_BEFORE_CLOUD_MS
              : REQUEST_COMPUTER_MS) -
            base.now(),
        );
        if (left < MIN_COMPUTER_ANSWER_MS) {
          session.stop({ type: "timed_out" });
        }
        // The owner gives the computer half of what the cloud shares.
        return cloudAnswers
          ? 2 *
              Math.max(
                MIN_COMPUTER_ANSWER_MS,
                Math.min(COMPUTER_BEFORE_CLOUD_MS, left),
              )
          : Math.max(MIN_COMPUTER_ANSWER_MS, left);
      }
      default:
        mode satisfies never;
        return panic("Unknown mode of a member's calls");
    }
  };

  const runNow: MemberCalls["run"] = async (call) => {
    // Unfinished background work is thrown away: no later call may start.
    if (mode === "background" && state.refusal !== null) {
      return Result.err(state.refusal);
    }
    const stays = pinned();
    const cloudAnswers = cloudUsable && !stays;
    const deadlineMs = deadlineOf(cloudAnswers);
    const answered = await refusedOr(
      async () =>
        await call({
          deps,
          place: {
            orgAIConfigStatus,
            storedChat: null,
            cloudRefusal: stays ? keptOnComputer() : undefined,
          },
          cloudAnswers,
          deadlineMs,
        }),
    );
    if (Result.isError(answered)) {
      state.refusal = refusalOfStopped(answered.error, cloudUsable);
      return Result.err(state.refusal);
    }
    if (mode === "background" && session.ranOn()?.target === "cloud") {
      // The same place for the rest, whatever a computer reports by then.
      session.stop({ type: "failed" });
    }
    return answered;
  };

  return {
    refusal: refused?.reason.type === "busy" ? null : refused,
    calls: {
      refusal: () => state.refusal,
      run: async (call) => {
        if (mode === "request") {
          return await runNow(call);
        }
        // The first call alone settles the place for those that follow it.
        if (!state.placing) {
          state.placing = true;
          try {
            return await runNow(call);
          } finally {
            placed.resolve(undefined);
          }
        }
        await placed.promise;
        return await runNow(call);
      },
    },
  };
};

/**
 * The refusal of a call kept on the computer although the organization has a
 * cloud model: a switched-off computer's own text would say it has none.
 */
const refusalOfStopped = (
  error: ActionUnavailableError,
  cloudUsable: boolean,
): ActionUnavailableError =>
  cloudUsable &&
  (error.reason.type === "organization_off" ||
    error.reason.type === "feature_off")
    ? refusedByCloud(error.reason, keptOnComputer())
    : error;
