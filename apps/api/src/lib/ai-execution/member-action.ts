import { panic, Result } from "better-result";
import type * as v from "valibot";

import type { ModelTask } from "@stll/ai-catalog";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import type { OwnedResult } from "@stll/api-contract/ai-execution";
import type { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";
import {
  CHAT_LOCAL_RUN_REFUSAL,
  MEMBER_ACCESS_LOST_CODE,
} from "@stll/api-contract/refusal-constants";
import { SWITCHED_OFF_ON_COMPUTER } from "@stll/api-contract/report-export-error";
import { sleepUntilAborted } from "@stll/concurrency/sleep-until-aborted";
import type { PermissionInput } from "@stll/permissions";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { UsageServiceTier } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { resolveCaching } from "@/api/lib/ai-config";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { aiHandlerError } from "@/api/lib/ai-error";
import {
  accessGapOf,
  actionComputerSide,
  type CallCloudOptions,
  cloudSideOfCall,
  type ComputerGap,
  type ComputerSide,
  openCompletionCeiling,
  refusalBeforeStart,
} from "@/api/lib/ai-execution/action-place";
import {
  completionDepsOfRequest,
  type CompletionSession,
  createCompletionSession,
  type CustomerCompletionDeps,
  type CustomerObjectDeps,
  type CustomerTextDeps,
  generateCustomerObject,
  ranOnOf,
  refusedOr,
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
  refusedByComputer,
} from "@/api/lib/errors/action-unavailable-error";
import { ModelDeadlineExceededError } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { RequestBudget } from "@/api/lib/load/request-budget";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { noMatter } from "@/api/lib/usage/usage-attribution";

export type OpenMemberActionOptions = {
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
        workspaceId: workspaceId ?? noMatter("unscoped_request"),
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

/** What a member reads who lost a matter while an AI action worked in it. */
export const matterAccessLostError = () =>
  new HandlerError({
    status: 404,
    code: MEMBER_ACCESS_LOST_CODE.matter,
    message:
      "You no longer have access to a matter this reads. Reload the page, " +
      "then try again.",
  });

/** What a member reads whose role no longer allows what an AI action does. */
export const memberRoleInsufficientError = () =>
  new HandlerError({
    status: 403,
    code: MEMBER_ACCESS_LOST_CODE.role,
    message:
      "Your role in this organization no longer allows this. Ask an " +
      "organization admin to change it, then try again.",
  });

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
  const holdsAll = async (tx: Transaction, needed: PermissionInput) => {
    const matters = await readableMattersOfMember({
      db: tx,
      organizationId,
      permissions: needed,
      userId,
      workspaceIds,
    });
    return workspaceIds.every((id) => matters.has(id));
  };
  const lost = await safeDb(async (tx) => {
    if (await holdsAll(tx, permissions)) {
      return null;
    }
    return (await holdsAll(tx, { workspace: ["read"] })) ? "role" : "matter";
  });
  if (Result.isError(lost)) {
    return Result.err(lost.error);
  }
  switch (lost.value) {
    case null:
      return Result.ok(undefined);
    case "role":
      return Result.err(memberRoleInsufficientError());
    case "matter":
      return Result.err(matterAccessLostError());
    default:
      lost.value satisfies never;
      return panic("Unknown loss of a member's access");
  }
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
/** How long one call of background work may take on the computer that took it. */
export const BACKGROUND_ANSWER_MS = 5 * 60_000;

/** How the calls of one action share the member's time and place. */
type MemberCallsMode =
  /** A request waits: the calls share its time, and each takes what it can. */
  | "request"
  /**
   * Nobody waits: a result comes from one place. The first call settles it, on
   * the computer as soon as that takes its run, and a computer that stops ends
   * the whole action.
   */
  | "background";

/** Where background work of many calls begins. */
export type MemberCallsStart = "cloud" | "computer";

/** The owner's collaborators, with a cloud generation where a caller names one. */
export type MemberCallsDeps = CustomerCompletionDeps &
  Partial<
    Pick<CustomerTextDeps, "generateText"> &
      Pick<CustomerObjectDeps, "generateObject">
  >;

/** What one call passes to the owner beside its own request. */
type MemberCall = {
  deps: MemberCallsDeps & { session: CompletionSession };
  place: Pick<
    CallCloudOptions,
    "cloudRefusal" | "orgAIConfigStatus" | "storedChat"
  >;
  /** Whether a cloud model may still take this call. */
  cloudAnswers: boolean;
  /** For the computer and the cloud together; undefined for no limit. */
  deadlineMs: number | undefined;
  /**
   * Whether the member's computer takes this call, for one that would ask a
   * cloud service of its own before the owner.
   */
  computerSide: () => Promise<ComputerSide>;
};

type MemberCallRun<T> = {
  /** Ends a call that waits for its place on the computer. */
  signal: AbortSignal | undefined;
  /** Made once per try: a call that found the computer full is made again. */
  call: (options: MemberCall) => Promise<Result<T, ActionUnavailableError>>;
};

/** The model calls of one action, on one computer or in the cloud. */
export type MemberCalls = {
  /**
   * Make one call; its error is the refusal of a call nothing can run. Any
   * other failure rejects, as the owner's does.
   */
  run: <T>(
    options: MemberCallRun<T>,
  ) => Promise<Result<T, ActionUnavailableError>>;
  /** Why the last refused call was refused; null while none was. */
  refusal: () => ActionUnavailableError | null;
  /** Where the calls ran so far; null before any was answered. */
  ranOn: CompletionSession["ranOn"];
};

export type OpenMemberCallsOptions = Omit<
  OpenMemberActionOptions,
  "budget" | "completionDeps" | "getOrgAISettings"
> & {
  settings: AIWorkSettings;
  mode: MemberCallsMode;
  /** The matters the calls read, and what the member needs there; null for none. */
  reads: MattersRead | null;
  completionDeps: (safeDb: SafeDb) => MemberCallsDeps;
  /**
   * What `memberCallsStart` answered, where the caller made room by it: work
   * it expects in the cloud then asks no computer that got ready since.
   */
  startsOn?: MemberCallsStart | undefined;
  /**
   * What a request has for these calls, where it needs time of its own after
   * them; a computer with a cloud model behind it then takes at most half.
   */
  requestMs?: number | undefined;
};

/**
 * Where the first call of background work would go now, for a worker that
 * plans the two apart. A full computer counts where no cloud model answers,
 * since the calls wait for it.
 */
export const memberCallsStart = async ({
  actionKind,
  completionDeps,
  organizationId,
  safeDb,
  settings: { orgAIConfig, orgAIConfigStatus },
  task,
  userId,
}: Omit<
  OpenMemberCallsOptions,
  "mode" | "reads" | "requestMs" | "startsOn"
>): Promise<MemberCallsStart> => {
  const deps = completionDeps(safeDb);
  const side = await actionComputerSide(deps, {
    actionKind,
    organizationId,
    userId,
  });
  if (side.type === "computer") {
    return "computer";
  }
  const cloud = cloudSideOfCall(deps.readCloud, {
    dataClass: "customer",
    orgAIConfig,
    orgAIConfigStatus,
    storedChat: null,
    task,
  });
  return side.gap.type === "busy" && cloud.type !== "usable"
    ? "computer"
    : "cloud";
};

const ACCESS_READ_FAILED = failureSink({
  event: "ai.member_calls.access_read_failed",
  expected: [],
});

type MemberChecksOptions = Pick<
  OpenMemberCallsOptions,
  "organizationId" | "reads" | "safeDb" | "userId"
>;

/**
 * What is read again before every call: an error when the member may start no
 * AI work any more or lost a matter the calls read, wherever the call would
 * go; otherwise why their computer may not be asked, or null.
 */
const memberChecks =
  (
    { readAccess, readSeat }: CustomerCompletionDeps,
    { organizationId, reads, safeDb, userId }: MemberChecksOptions,
  ) =>
  async (): Promise<Result<ComputerGap | null, ActionUnavailableError>> => {
    const owner = { organizationId, userId };
    const barred = (refusal: HandlerError) =>
      Result.err(refusedByCloud({ type: "barred" }, refusal));
    const seat = await readSeat(owner);
    if (Result.isError(seat)) {
      return barred(seat.error);
    }
    if (reads !== null) {
      const access = await requireMattersReadable({
        ...reads,
        ...owner,
        safeDb,
      });
      if (Result.isError(access)) {
        if (HandlerError.is(access.error)) {
          return barred(access.error);
        }
        observeFailure(access.error, {
          sink: ACCESS_READ_FAILED,
          ctx: { organizationId },
        });
        return barred(storedAIConfigUnreadableError());
      }
    }
    return Result.ok(accessGapOf(await readAccess(owner)));
  };

/** Places for calls that run at once, given in the order they were asked for. */
const placesInOrder = (count: number) => {
  const state = { free: count };
  const waiting: (() => void)[] = [];
  return {
    take: async () => {
      if (state.free > 0) {
        state.free -= 1;
        return;
      }
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    },
    give: () => {
      const next = waiting.shift();
      if (next === undefined) {
        state.free += 1;
        return;
      }
      next();
    },
  };
};

/** What work that began on a computer says once it was switched off there. */
const switchedOffError = (code: keyof typeof SWITCHED_OFF_ON_COMPUTER) =>
  new HandlerError({
    code,
    status: 409,
    message: SWITCHED_OFF_ON_COMPUTER[code],
  });

/** Why a call kept on the computer asks no cloud model that is there. */
const keptOnComputer = () =>
  switchedOffError(AI_FAILURE_CODES.local_runner_turned_off);

type CallsBeforeCloudOptions = {
  deps: MemberCall["deps"] & {
    beforeFallback: NonNullable<CustomerCompletionDeps["beforeFallback"]>;
  };
  mode: MemberCallsMode;
  places: ReturnType<typeof placesInOrder>;
  /** What a request still has for a computer with the cloud behind it. */
  computerTimeLeft: () => number;
  tryOnce: <T>(
    call: MemberCallRun<T>["call"],
    callDeps: MemberCall["deps"],
  ) => Promise<Result<T, ActionUnavailableError>>;
};

/**
 * Calls the cloud can take as well. Each waits for its place while the
 * computer serves the request, and gives it back as soon as it turns to the
 * cloud, where nothing holds the others up.
 */
const callsBeforeCloud = ({
  computerTimeLeft,
  deps,
  mode,
  places,
  tryOnce,
}: CallsBeforeCloudOptions) => {
  /** Whether the computer serves none of the calls still to come. */
  const computer = { left: false };
  const computerLeft = () => computer.left;

  return async <T>({
    call,
    signal,
  }: MemberCallRun<T>): Promise<Result<T, ActionUnavailableError>> => {
    if (computerLeft()) {
      return await tryOnce(call, deps);
    }
    await places.take();
    const place = { held: true };
    const leave = () => {
      if (place.held) {
        place.held = false;
        places.give();
      }
    };
    const waitsForComputer = (gap: ComputerGap) =>
      mode === "request" &&
      gap.type === "busy" &&
      computerTimeLeft() - deps.pollMs >= MIN_COMPUTER_ANSWER_MS;
    const callDeps = {
      ...deps,
      session: {
        ...deps.session,
        computer: async (choose) => {
          const side = await deps.session.computer(choose);
          if (side.type === "gap") {
            // One that is only full is asked again by the next call.
            computer.left ||= side.gap.type !== "busy";
            leave();
          }
          return side;
        },
      },
      beforeFallback: async (gap) => {
        // The computer serves this request and is full of the member's other
        // work: the call keeps its place and asks it again.
        if (waitsForComputer(gap)) {
          return Result.err(refusedByComputer(gap, keptOnComputer()));
        }
        leave();
        return await deps.beforeFallback(gap);
      },
    } satisfies MemberCall["deps"];
    try {
      for (;;) {
        if (computerLeft()) {
          leave();
        }
        const answered = await tryOnce(call, callDeps);
        if (
          Result.isOk(answered) ||
          answered.error.reason.type !== "busy" ||
          mode !== "request" ||
          signal?.aborted === true
        ) {
          return answered;
        }
        await sleepUntilAborted(
          deps.pollMs,
          signal ?? new AbortController().signal,
        );
      }
    } finally {
      leave();
    }
  };
};

/**
 * Open an action that asks a model many times, in a member's request or in
 * work the member started. Its calls share one computer and leave a place
 * there free: while the computer takes calls, a surplus one waits for its
 * turn, in the order of asking, and its time starts with its place. Access is
 * read again before every call, wherever it goes.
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
  requestMs = Number.POSITIVE_INFINITY,
  safeDb,
  settings: { orgAIConfig, orgAIConfigStatus },
  startsOn,
  task,
  userId,
}: OpenMemberCallsOptions): Promise<{
  calls: MemberCalls;
  refusal: ActionUnavailableError | null;
}> => {
  const service = completionDeps(safeDb);
  const base =
    mode === "background"
      ? // Its first call begins with a cloud model behind it and is bound to the
        // computer once that takes the run, so it has the time of all others.
        { ...service, answerMs: BACKGROUND_ANSWER_MS }
      : service;
  const openedAt = base.now();
  const session = createCompletionSession({ whenFull: "ask-again" });
  const check = memberChecks(base, { organizationId, reads, safeDb, userId });
  const places = placesInOrder(openCompletionCeiling(actionKind));

  /** Background work a computer took stays there, whatever comes of its run. */
  const pinned = () => mode === "background" && session.hasBegun();

  const deps = {
    ...base,
    session,
    beforeRun: check,
    beforeFallback: async (gap) =>
      pinned()
        ? Result.err(refusedByComputer(gap, keptOnComputer()))
        : (await check()).map(() => undefined),
  } satisfies MemberCallsDeps;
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
  if (startsOn === "cloud" && cloudUsable) {
    session.stop({ type: "failed" });
  }
  const state: {
    /** Whether a call already settles the place of a background action. */
    placing: boolean;
    refusal: ActionUnavailableError | null;
  } = { placing: false, refusal: null };
  const placed = Promise.withResolvers<undefined>();

  /** What a request still has for its calls. */
  const requestLeft = (cloudAnswers: boolean) =>
    Math.floor(
      openedAt +
        (cloudAnswers
          ? Math.min(REQUEST_COMPUTER_BEFORE_CLOUD_MS, requestMs / 2)
          : Math.min(REQUEST_COMPUTER_MS, requestMs)) -
        base.now(),
    );

  const deadlineOf = (cloudAnswers: boolean): number | undefined => {
    switch (mode) {
      case "background":
        return cloudAnswers ? undefined : BACKGROUND_ANSWER_MS;
      case "request": {
        const left = requestLeft(cloudAnswers);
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

  const tryOnce = async <T>(
    call: MemberCallRun<T>["call"],
    cloudAnswers: boolean,
    callDeps: MemberCall["deps"] = deps,
  ): Promise<Result<T, ActionUnavailableError>> => {
    const allowed = await check();
    if (Result.isError(allowed)) {
      return Result.err(allowed.error);
    }
    const deadlineMs = deadlineOf(cloudAnswers);
    return await refusedOr(
      async () =>
        await call({
          deps: callDeps,
          place: {
            orgAIConfigStatus,
            storedChat: null,
            cloudRefusal: pinned() ? keptOnComputer() : undefined,
          },
          cloudAnswers,
          deadlineMs,
          computerSide: async () =>
            await actionComputerSide(callDeps, {
              actionKind,
              organizationId,
              userId,
            }),
        }),
    );
  };

  /** Whether a call that found the computer full asks it once more. */
  const asksAgain = (
    error: ActionUnavailableError,
    signal: AbortSignal | undefined,
  ) =>
    error.reason.type === "busy" &&
    signal?.aborted !== true &&
    (mode === "background" ||
      requestLeft(false) - base.pollMs >= MIN_COMPUTER_ANSWER_MS);

  /** A call only the computer can answer, once it has a place there. */
  const tryInOrder = async <T>({
    call,
    signal,
  }: MemberCallRun<T>): Promise<Result<T, ActionUnavailableError>> => {
    await places.take();
    try {
      for (;;) {
        // Unfinished background work is thrown away: no later call may start.
        if (mode === "background" && state.refusal !== null) {
          return Result.err(state.refusal);
        }
        // db-await-in-loop: one more try after a wait, with the access read again.
        const answered = await tryOnce(call, false);
        // Other work of the member can hold the computer's places meanwhile.
        if (Result.isOk(answered) || !asksAgain(answered.error, signal)) {
          return answered;
        }
        await sleepUntilAborted(
          base.pollMs,
          signal ?? new AbortController().signal,
        );
      }
    } finally {
      places.give();
    }
  };

  const tryBeforeCloud = callsBeforeCloud({
    deps,
    mode,
    places,
    computerTimeLeft: () => requestLeft(true),
    tryOnce: async (call, callDeps) => await tryOnce(call, true, callDeps),
  });

  const runNow: MemberCalls["run"] = async (options) => {
    const cloudAnswers = cloudUsable && !pinned();
    if (mode === "background" && state.refusal !== null) {
      return Result.err(state.refusal);
    }
    const first = cloudAnswers ? await tryBeforeCloud(options) : null;
    // A computer that took the run and then had no room keeps the action.
    const waits =
      first === null ||
      (Result.isError(first) && first.error.reason.type === "busy" && pinned());
    const answered = waits ? await tryInOrder(options) : first;
    if (Result.isError(answered)) {
      state.refusal = refusalOfStopped(answered.error, session.hasBegun());
      return Result.err(state.refusal);
    }
    if (mode === "background" && cloudUsable && !session.hasBegun()) {
      // The cloud for the rest, whatever a computer reports by then.
      session.stop({ type: "failed" });
    }
    return answered;
  };

  return {
    refusal: refused?.reason.type === "busy" ? null : refused,
    calls: {
      refusal: () => state.refusal,
      ranOn: session.ranOn,
      run: async (options) => {
        if (mode === "request") {
          return await runNow(options);
        }
        // The first call alone settles the place for those that follow it.
        if (!state.placing) {
          state.placing = true;
          try {
            return await runNow(options);
          } finally {
            placed.resolve(undefined);
          }
        }
        await placed.promise;
        return await runNow(options);
      },
    },
  };
};

/**
 * The refusal of a call whose computer was switched off after it began the
 * work: that is what happened, whether or not a cloud model is there.
 */
const refusalOfStopped = (
  error: ActionUnavailableError,
  hasBegun: boolean,
): ActionUnavailableError => {
  if (!hasBegun) {
    return error;
  }
  const { reason } = error;
  switch (reason.type) {
    case "organization_off":
      return refusedByCloud(
        reason,
        switchedOffError(CHAT_LOCAL_RUN_REFUSAL.organizationOff),
      );
    case "feature_off":
      return refusedByComputer({ type: "stopped_by_member" }, error);
    case "barred":
    case "no_desktop_path":
    case "no_acting_member":
    case "not_text":
    case "policy_unreadable":
    case "computers_unreadable":
    case "not_connected":
    case "busy":
    case "needs_login":
    case "limited":
    case "harness_unavailable":
    case "went_away":
    case "not_reached":
    case "lost":
    case "stopped_by_member":
    case "failed":
    case "too_large":
    case "disk_full":
    case "timed_out":
    case "invalid_answer":
      return error;
    default:
      reason satisfies never;
      return panic("Unknown reason of a refused action");
  }
};
