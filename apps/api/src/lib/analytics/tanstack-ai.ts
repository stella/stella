import {
  type ChatMiddleware,
  type ChatMiddlewareContext,
  EventType,
  type TokenUsage,
} from "@tanstack/ai";
import { panic, Result } from "better-result";

import type { ModelOverrideGroup, ModelTask } from "@stll/ai-catalog";
import type { AIErrorKind } from "@stll/api-contract";
import {
  sanitizeErrorAttributesForOutput,
  sanitizeErrorForOutput,
  sanitizeQueryErrorText,
} from "@stll/errors";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { UsageActionType, UsageServiceTier } from "@/api/db/schema";
import {
  type ModelLookup,
  modelLookupLabel,
  modelLookupTask,
  type OrgAIConfig,
} from "@/api/lib/ai-config";
import {
  classifyAIBoundaryFailure,
  classifyAIError,
  isAnticipatedAIFailure,
  providerErrorBody,
  providerStatusFields,
} from "@/api/lib/ai-error";
import { captureError as captureTelemetryError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { AIDataClass } from "@/api/lib/chat/ai-data-policy";
import { recordedStopReasonOf } from "@/api/lib/chat/provider-stop-reasons";
import {
  finishReasonOf,
  type TanStackTextFinishReason,
} from "@/api/lib/chat/tanstack-chat-runtime";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import { sanitizeHandoffDiagnosticText } from "@/api/lib/errors/handoff-diagnostics";
import {
  deadlineCutOf,
  ModelRunError,
} from "@/api/lib/errors/provider-call-error";
import { kindWithProviderSetup } from "@/api/lib/errors/provider-call-failure";
import {
  bindFailureToRequest,
  failureCauses,
  type ProviderAttempt,
  type ProviderAttemptVerdict,
  providerGenerationOf,
  type ProviderRequestEnd,
  type ProviderRequestIdentity,
  providerRequestOf,
  unsentProviderRequest,
  type UnsentRequestEnd,
} from "@/api/lib/errors/provider-request";
import { createProviderDiagnostic } from "@/api/lib/errors/redacted-provider-diagnostic";
import {
  AIGenerationCancelledError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { emitPromptCacheMetric } from "@/api/lib/observability/request-metrics";
import type { PromptCacheMetricSurface } from "@/api/lib/observability/request-metrics";
import {
  getTanStackTextModelInfoById,
  getTanStackTextModelInfoForLookup,
  type ResolvedTanStackTextModelInfo,
  resolveEffectiveServiceTierForProvider,
} from "@/api/lib/tanstack-ai-models";
import { tokenUsageFromTerminalChunk } from "@/api/lib/tanstack-ai-usage";
import { recordDesktopUsage } from "@/api/lib/usage/desktop-usage";
import { incrementLaneCounter } from "@/api/lib/usage/lane-budget";
import type { ManagedModelTier } from "@/api/lib/usage/managed-model-tier";
import {
  normalizeProviderPromptTokens,
  providerUsageFromTokens,
} from "@/api/lib/usage/unit-model";
import {
  type noMatter,
  type UsageLane,
  usageSettlement,
} from "@/api/lib/usage/usage-attribution";
import { recordUsageEvent } from "@/api/lib/usage/usage-ledger";
import {
  adapterTokenCounts,
  type UsageModelCall,
} from "@/api/lib/usage/usage-model-call";

import { getServerAnalytics } from "./client";
import {
  type AIFailureReason,
  type AIGenerationFailureOrigin,
  type AIGenerationFailureProperties,
  type AnalyticsPrimitive,
  type CountBucket,
  type LatencyBucket,
  type SafeAIAnalyticsMetadata,
  SERVER_ANALYTICS_EVENTS,
  type ServerAnalytics,
  type TokenBucket,
} from "./server-analytics";

type AnalyticsMetadata = Record<string, AnalyticsPrimitive>;

// What a cancelled send's model-call record names as its error.
const SEND_CANCELLED_MESSAGE = "The model call was cancelled";

const HTTP_SERVER_ERROR_MIN = 500;

// A fault recording a request's end, inside its retry loop: reported, never
// thrown in place of the request's own outcome.
const VERDICT_RECORD_FAILED = failureSink({
  event: "tanstack_ai.analytics.verdict_record_failed",
  expected: [],
});

/** What one run accumulates across its middleware hooks. */
type RunAnalyticsState = {
  /** Start of the current agent-loop iteration (one model call). */
  iterationStartedAt: number;
  finishReason: TanStackTextFinishReason;
  /** The provider's own stop reason, where its table lists it. */
  providerStopReason: string | undefined;
  outputTokens: number | undefined;
  toolCount: number;
  /** Sum of every iteration's reported usage. */
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  usageReported: boolean;
  /** Each onUsage is a billable call, including retries within one iteration. */
  usageCalls: number;
  /** What the call that failed reported before it failed, for its
   *  generation record. */
  failedCallUsage: { promptTokens: number; completionTokens: number } | null;
  /** Structured output reports usage before its terminal chunk. */
  pendingGeneration: {
    ctx: ChatMiddlewareContext;
    iterationStartedAt: number;
    usage: TokenUsage;
  } | null;
  /** The provider detail the run error carried, which the error TanStack
   *  hands `onError` no longer holds. */
  runErrorDetail: unknown;
  /** Where the current model call stands with its one generation record. */
  call: ModelCallRecord;
};

/**
 * A model call's one generation record: `open` while the call is in flight;
 * `answered` once it finished, its record waiting for the usage the engine
 * reports after the finish (a call that reports none is recorded without
 * token counts when the next call starts or the run ends); `failed` once its
 * run error arrived, its record the send's failure hook's; `recorded` once
 * written. A send that fails or is aborted records the call it cut as
 * failed; a call that had answered (an abort while a tool runs) keeps its
 * own record.
 */
type ModelCallRecord =
  | { type: "open" }
  | {
      type: "answered";
      ctx: ChatMiddlewareContext;
      /** From the call's start to its finish. */
      durationMs: number;
    }
  | { type: "failed" }
  | { type: "recorded" };

// Whether a send's failure or abort cuts a model call that has no record
// yet: one in flight, or one whose run error arrived.
const callAwaitsFailureRecord = (run: RunAnalyticsState | undefined) => {
  if (run === undefined) {
    return true;
  }
  switch (run.call.type) {
    case "open":
    case "failed":
      return true;
    case "answered":
    case "recorded":
      return false;
    default:
      run.call satisfies never;
      return panic("Unhandled model call record");
  }
};

/**
 * Which model call reported the usage: one that finished, one whose run
 * error carried what the provider reported before it failed, or a
 * structured call whose end is still to come. The engine never sends a call
 * again itself (`StreamChatChunksOptions` leaves it no `retry` and no
 * `onModelError`), so outside structured output usage follows its call's
 * terminal chunk.
 */
type UsageSource = "failed-call" | "finished-call" | "pending-call";

const usageSourceOf = (
  ctx: ChatMiddlewareContext,
  run: RunAnalyticsState,
): UsageSource => {
  if (ctx.phase === "structuredOutput") {
    return "pending-call";
  }
  return run.call.type === "failed" ? "failed-call" : "finished-call";
};

export type TanStackAIUsageMetering = {
  actionType: UsageActionType;
  /**
   * Budget this turn settles against, decided at routing time.
   * Omitted = the org pool (every caller before lane routing landed).
   */
  lane?: UsageLane;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  serviceTier: UsageServiceTier;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | ReturnType<typeof noMatter>;
};

export type AIUsageMetering = TanStackAIUsageMetering;

/**
 * What the calls are for, recorded on every usage event: a task (default
 * `chat`), or a role an admin picks a model for (`browse`), which records the
 * role and resolves the role's model. A call names one, never both.
 */
const analyticsModelLookup = (use: {
  modelTask?: ModelTask | undefined;
  modelOverrideGroup?: ModelOverrideGroup | undefined;
}): ModelLookup => {
  if (use.modelOverrideGroup === undefined) {
    return { task: use.modelTask ?? "chat" };
  }
  if (use.modelTask !== undefined) {
    return panic("Analytics callbacks name a task or a role, not both");
  }
  return { overrideGroup: use.modelOverrideGroup };
};

type TanStackAIAnalyticsProps = {
  /** The task the calls run for; omit when `modelOverrideGroup` is set. */
  modelTask?: ModelTask;
  /** The admin-chosen role the calls run for (`browse`), instead of a task. */
  modelOverrideGroup?: ModelOverrideGroup;
  dataClass: AIDataClass;
  feature: string;
  traceId: string;
  sessionId?: string;
  distinctId?: string;
  properties?: AnalyticsMetadata;
  analytics?: ServerAnalytics;
  /**
   * Explicit per-turn model selection (dev override or validated
   * thread model). When set, metering rates this model instead of the
   * role default.
   */
  selectedModelId?: string | undefined;
  orgAIConfig?: OrgAIConfig | null;
  /**
   * The managed model tier the metered dispatches run at (their admission's
   * `modelTier`), so metering rates the model the tier served.
   */
  modelTier: ManagedModelTier;
  /**
   * Analytics-only organization identity for org-scoped calls that do not
   * meter usage (fixed-cost or internal features). Metered calls derive the
   * organization from `usageMetering` and may omit this.
   */
  organizationId?: SafeId<"organization"> | null;
  /**
   * The surface whose model calls report their input tokens and prompt-cache
   * hit rate as a metric (`emitPromptCacheMetric`), one line per call that
   * reported usage, finished or failed. Omitted: no metric.
   */
  promptCacheSurface?: PromptCacheMetricSurface | undefined;
  usageMetering?: TanStackAIUsageMetering;
  /** The monotonic clock latencies are measured on; `performance.now()` when
   *  omitted. */
  clock?: { monotonic: () => number } | undefined;
};

export type TanStackAIAnalyticsCallbacks = {
  /** Shared attribution for nested non-generative model calls. */
  readonly usageMetering?: AIUsageMetering | undefined;
  /** Bind one request without changing callbacks shared by concurrent runs. */
  forModel: (
    model: Omit<ResolvedTanStackTextModelInfo, "availability">,
  ) => TanStackAIAnalyticsCallbacks;
  /**
   * The middleware for one send. A send is opened by the request that owns
   * its retries (`provider-request.ts`), which decides whether the send's
   * failure ended the request (`ai_generation_failed`) or was sent again
   * (`ai_generation_attempt_failed`).
   */
  middlewareFor: (attempt: ProviderAttempt) => ChatMiddleware;
  captureError: (error: unknown) => void;
  /**
   * A request that ended before its first send, from its scope: its one
   * end. A send's verdict records every other request's.
   */
  captureUnsentEnd: (ended: UnsentRequestEnd) => void;
  /** A request opened, from its scope: its latency runs from here. */
  openRequest: (request: ProviderRequestIdentity) => void;
  /**
   * A generation a member's computer answered through its own harness
   * subscription: recorded with provider `desktop:<harness>` and no managed
   * provider cost. Absent where a caller supplies its own callbacks.
   */
  captureDesktopGeneration?: (generation: DesktopGeneration) => void;
};

/** What a chat run's telemetry needs: a middleware per send, and the end
 *  of a run that sent nothing. */
export type ChatRunAnalytics = Pick<
  TanStackAIAnalyticsCallbacks,
  "captureUnsentEnd" | "middlewareFor" | "openRequest"
>;

/** One answer a member's computer produced for an AI action. */
export type DesktopGeneration = {
  usage?: TokenUsage | undefined;
  runId: string;
  harness: string;
  model: string;
  latencyMs: number;
};

type TanStackAIFeatureAnalytics = TanStackAIAnalyticsCallbacks & {
  /** A request refused before any model call: a failure, but no generation. */
  captureRefusal: (error: unknown) => void;
};

const SERVER_DISTINCT_ID = "server";
const ONE_SECOND_MS = 1000;

const bucketTokenCount = (count: number | undefined): TokenBucket => {
  if (count === undefined || count < 1000) {
    return "0_1k";
  }
  if (count < 5000) {
    return "1k_5k";
  }
  if (count < 20_000) {
    return "5k_20k";
  }
  return "20k_plus";
};

const bucketLatency = (seconds: number): LatencyBucket => {
  if (seconds < 2) {
    return "0_2s";
  }
  if (seconds < 10) {
    return "2_10s";
  }
  if (seconds < 30) {
    return "10_30s";
  }
  return "30s_plus";
};

const bucketCount = (count: number): CountBucket => {
  if (count === 0) {
    return "0";
  }
  if (count === 1) {
    return "1";
  }
  if (count <= 3) {
    return "2_3";
  }
  return "4_plus";
};

const pickSafeMetadata = (
  properties: AnalyticsMetadata | undefined,
): SafeAIAnalyticsMetadata => {
  if (!properties) {
    return {};
  }

  const safeProperties: SafeAIAnalyticsMetadata = {};
  for (const [key, value] of Object.entries(properties)) {
    switch (key) {
      case "content_type":
        safeProperties.content_type = value;
        break;
      case "feature_area":
        safeProperties.feature_area = value;
        break;
      case "file_count":
        safeProperties.file_count = value;
        break;
      case "jurisdiction":
        safeProperties.jurisdiction = value;
        break;
      case "language":
        safeProperties.language = value;
        break;
      case "organization_id":
        safeProperties.organization_id = value;
        break;
      case "page_number":
        safeProperties.page_number = value;
        break;
      case "property_count":
        safeProperties.property_count = value;
        break;
      case "result_count":
        safeProperties.result_count = value;
        break;
      case "workspace_id":
        safeProperties.workspace_id = value;
        break;
      default:
        break;
    }
  }
  return safeProperties;
};

const resolveTanStackEffectiveServiceTier = ({
  modelInfo,
  serviceTier,
}: {
  modelInfo: ResolvedTanStackTextModelInfo;
  serviceTier: UsageServiceTier;
}): UsageServiceTier =>
  resolveEffectiveServiceTierForProvider({
    provider: modelInfo.provider,
    region: modelInfo.region,
    serviceTier,
  });

const usageServiceTierFromModelOptions = ({
  fallback,
  modelOptions,
}: {
  fallback: UsageServiceTier;
  modelOptions: ChatMiddlewareContext["modelOptions"];
}): UsageServiceTier => {
  if (!isRecord(modelOptions)) {
    return fallback;
  }

  const openAIServiceTier = modelOptions["service_tier"];
  if (openAIServiceTier === "default") {
    return "standard";
  }

  const serviceTier = modelOptions["serviceTier"];
  if (serviceTier === "standard") {
    return "standard";
  }

  return fallback;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// TanStack rebuilds a run error as a plain `Error` from the event's message
// and code, dropping the provider detail the adapter forwarded beside them.
// Restore that detail as the cause so the classifier reads the same evidence
// as the chat stream's own run-error handling.
const withRunErrorDetail = (error: unknown, detail: unknown): unknown => {
  if (
    detail === undefined ||
    !(error instanceof Error) ||
    error.cause !== undefined
  ) {
    return error;
  }
  const restored: Error & { code?: unknown } = new Error(error.message, {
    cause: detail,
  });
  if ("code" in error) {
    restored.code = error.code;
  }
  return restored;
};

const recordTanStackConsumption = async ({
  answeredModelId,
  cacheReadTokens,
  cacheWriteTokens,
  completionTokens,
  config,
  repeatedSlot,
  modelInfo,
  reportedTokens,
  usageId,
  serviceTier,
  uncachedInputTokens,
}: {
  answeredModelId: string | undefined;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  completionTokens: number;
  config: TanStackAIAnalyticsProps;
  repeatedSlot: boolean;
  modelInfo: ResolvedTanStackTextModelInfo;
  /** What the provider reported; the other counts are normalized to price. */
  reportedTokens: UsageModelCall["tokens"];
  usageId: string;
  serviceTier: UsageServiceTier;
  uncachedInputTokens: number;
}): Promise<void> => {
  const metering = config.usageMetering;
  if (!metering) {
    return;
  }

  const effectiveServiceTier = resolveTanStackEffectiveServiceTier({
    modelInfo,
    serviceTier,
  });
  const usage = providerUsageFromTokens({
    actionType: metering.actionType,
    cacheReadTokens,
    cacheWriteTokens,
    isByok: modelInfo.keySource === "byok",
    modelId: modelInfo.modelId,
    outputTokens: completionTokens,
    provider: modelInfo.provider,
    serviceTier: effectiveServiceTier,
    uncachedInputTokens,
  });
  const { unitsConsumed, rawUsageMicroUnits } =
    usage.type === "priced"
      ? usage
      : { unitsConsumed: 0, rawUsageMicroUnits: null };

  const settlement = usageSettlement(
    unitsConsumed,
    repeatedSlot ? "uncounted" : metering.lane,
  );
  const { lane } = settlement;
  const result = await metering.safeDb(async (tx) => {
    const recorded = await recordUsageEvent({
      tx,
      actionType: metering.actionType,
      unitsConsumed: settlement.unitsConsumed,
      isByok: modelInfo.keySource === "byok",
      lane,
      modelTask: modelLookupLabel(analyticsModelLookup(config)),
      modelCall: {
        provider: modelInfo.provider,
        requestedModelId: modelInfo.modelId,
        answeredModelId,
        tokens: reportedTokens,
      },
      organizationId: metering.organizationId,
      rawUsageMicroUnits,
      serviceTier: effectiveServiceTier,
      idempotencyKey: `generation:${usageId}`,
      traceId: config.traceId,
      userId: metering.userId,
      workspaceId:
        typeof metering.workspaceId === "string" ? metering.workspaceId : null,
    });
    // Allowance/fallback consumption settles against the user's lane
    // counter in the SAME transaction as the event, so a crash between
    // the two cannot leave settled work uncounted. Duplicate callbacks
    // dedupe on the event and must not double-increment the counter.
    // An unpriced call spent nothing a lane counter tracks.
    if (
      recorded.status === "recorded" &&
      lane !== "pool" &&
      rawUsageMicroUnits !== null
    ) {
      await incrementLaneCounter({
        tx,
        organizationId: metering.organizationId,
        userId: metering.userId,
        kind: lane === "fallback" ? "fallback_weekly" : "daily",
        microUnits: rawUsageMicroUnits,
      });
    }
    return recorded;
  });

  if (Result.isError(result)) {
    captureTelemetryError(
      result.error,
      handlerErrorContext("analytics.recordTanStackConsumption.result_error", {
        organization_id: metering.organizationId,
        source: "usage.tanstack_ai",
        trace_id: config.traceId,
      }),
    );
  }
};

/**
 * What a root callbacks instance and every `forModel` descendant share. A
 * caller binds a model with `forModel`, the descendant's middleware records
 * a failed run, and the caller's own catch reports the same failure on the
 * root: both report into one family, so the failure is recorded once.
 */
type CallbacksFamily = {
  /** The old plan key was the run and its usage index within this trace.
   * Keep that boundary in memory, never the caller's run id in the ledger. */
  readonly billedSlots: Map<string, number>;
  readonly analytics: ServerAnalytics;
  readonly requests: FamilyRequests;
};

/**
 * What the family keeps of the requests it serves. Every request records its
 * own end from its scope (a send's verdict, or `captureUnsentEnd`), so a
 * caller's catch needs nothing per request: a failure that names a request
 * or a generation that opened one is already recorded.
 */
type FamilyRequests = {
  /**
   * When each served request's first send opened. A request's terminal
   * latency runs from there, however long the callbacks lived before it.
   */
  readonly startedAt: WeakMap<ProviderRequestIdentity, number>;
};

/** What a send's hooks learned about how it ended. */
type SendOutcome =
  | {
      type: "finished";
      /** The last iteration's usage, as the engine reports it at finish. */
      usage: TokenUsage | undefined;
    }
  | { type: "failed"; properties: AIGenerationFailureProperties }
  | { type: "cancelled" };

/** One send's record, read when its request decides what the send was. */
type SendRecord = {
  outcome: SendOutcome | undefined;
  /** The run the send dispatched, once a hook saw it. */
  run: RunAnalyticsState | undefined;
};

/** How a request ended: its one terminal record. */
type RequestEnding =
  | { type: "completed" }
  | { type: "failed"; properties: AIGenerationFailureProperties }
  | { type: "cancelled" };

/**
 * Whether `signal`'s abort caused `error`: the error is, or wraps, the abort
 * reason. Fetch rejects with the reason itself and the provider SDKs keep it
 * as `cause`. A name alone is no evidence: a provider's own timeout is named
 * like an abort, and a failure that only ended as the signal fired (a parse
 * error thrown during cleanup) carries no reason at all.
 */
const abortCaused = (error: unknown, signal: AbortSignal): boolean =>
  error === signal.reason ||
  failureCauses(error).some(
    (cause) =>
      cause === signal.reason ||
      // A reason that is no object ends the chain as the last cause's cause.
      ("cause" in cause && cause.cause === signal.reason),
  );

const createFamilyMember = (
  family: CallbacksFamily,
  config: Omit<TanStackAIAnalyticsProps, "analytics">,
  resolvedModel:
    Omit<ResolvedTanStackTextModelInfo, "availability"> | undefined,
): TanStackAIFeatureAnalytics => {
  const { analytics } = family;
  const distinctId = config.distinctId ?? SERVER_DISTINCT_ID;
  const lookup = analyticsModelLookup(config);
  const modelTask = modelLookupTask(lookup);
  // Group attachment is derived centrally so call sites cannot forget it:
  // from the metering context when present, else from the analytics-only
  // organization identity. Events with neither stay ungrouped.
  const analyticsOrganizationId =
    config.usageMetering?.organizationId ?? config.organizationId ?? null;
  const groups =
    analyticsOrganizationId === null
      ? {}
      : { groups: { organization: analyticsOrganizationId } };
  const selectedModelId = config.selectedModelId;
  let modelInfo: ResolvedTanStackTextModelInfo | null | undefined =
    resolvedModel === undefined
      ? undefined
      : { ...resolvedModel, availability: "available" };
  const monotonic = config.clock?.monotonic ?? (() => performance.now());
  // A failure no served request owns (a caller's catch, a refusal) measures
  // from here, the nearest start it has.
  const createdAt = monotonic();
  // Per-run state, keyed by `ctx.runId`: one callbacks instance may serve
  // several `chat()` requests (template filling shares one across up to
  // four concurrent field resolutions), so nothing a hook accumulates may
  // live on the closure. Entries are dropped by the terminal hooks; a run
  // that parks at an interrupt keeps its entry for the instance's lifetime.
  const runs = new Map<string, RunAnalyticsState>();
  // The run's state as its call failed; it leaves the run table.
  const takeFailedRun = (
    ctx: ChatMiddlewareContext,
  ): RunAnalyticsState | undefined => {
    const run = runs.get(ctx.runId);
    if (run?.pendingGeneration) {
      run.failedCallUsage = run.pendingGeneration.usage;
      run.pendingGeneration = null;
    }
    runs.delete(ctx.runId);
    return run;
  };

  const runState = (ctx: ChatMiddlewareContext): RunAnalyticsState => {
    const existing = runs.get(ctx.runId);
    if (existing) {
      return existing;
    }
    const now = monotonic();
    const created: RunAnalyticsState = {
      iterationStartedAt: now,
      finishReason: null,
      providerStopReason: undefined,
      outputTokens: undefined,
      toolCount: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      usageReported: false,
      usageCalls: 0,
      failedCallUsage: null,
      pendingGeneration: null,
      runErrorDetail: undefined,
      call: { type: "open" },
    };
    runs.set(ctx.runId, created);
    return created;
  };

  const resolveAnalyticsModelInfo =
    (): ResolvedTanStackTextModelInfo | null => {
      if (modelInfo !== undefined) {
        return modelInfo;
      }

      const resolved = Result.try({
        try: () =>
          // An explicit per-turn selection outranks the role default:
          // metering must rate the model that actually served the turn.
          selectedModelId !== undefined
            ? getTanStackTextModelInfoById(
                selectedModelId,
                config.orgAIConfig,
                modelTask,
                {
                  dataClass: config.dataClass,
                  modelTier: config.modelTier,
                },
              )
            : getTanStackTextModelInfoForLookup(lookup, config.orgAIConfig, {
                dataClass: config.dataClass,
                organizationId: analyticsOrganizationId,
                modelTier: config.modelTier,
              }),
        catch: (error) => error,
      });
      if (Result.isError(resolved)) {
        modelInfo = null;
        logger.warn("tanstack_ai.analytics.model_info_unavailable", {
          "ai.feature": config.feature,
          "ai.task": modelTask,
          "error.type": errorTag(resolved.error),
        });
      } else {
        modelInfo = resolved.value;
      }

      return modelInfo;
    };

  // The failure's properties, read when it happens: a send's verdict can
  // arrive after the retry wait.
  const failureProperties = ({
    error,
    failureReason,
    failureKind,
    providerStatus,
    resolvedModelInfo,
    startedAt,
  }: {
    error: unknown;
    failureReason: AIFailureReason;
    failureKind: AIErrorKind;
    providerStatus: string | undefined;
    resolvedModelInfo: ResolvedTanStackTextModelInfo | null;
    /** Where the failure's latency runs from, on `monotonic`. */
    startedAt: number;
  }): AIGenerationFailureProperties => ({
    ...pickSafeMetadata(config.properties),
    error_message_kind: "non_standard",
    error_type: errorTag(error),
    failure_reason: failureReason,
    failure_kind: failureKind,
    ...(providerStatus === undefined
      ? {}
      : { provider_status: providerStatus }),
    feature: config.feature,
    latency_bucket: bucketLatency((monotonic() - startedAt) / ONE_SECOND_MS),
    ...(resolvedModelInfo
      ? {
          model: resolvedModelInfo.modelId,
          model_key_source: resolvedModelInfo.keySource,
          provider: resolvedModelInfo.provider,
          ...(resolvedModelInfo.region
            ? { region: resolvedModelInfo.region }
            : {}),
        }
      : {}),
  });

  const captureRequestFailed = (
    properties: AIGenerationFailureProperties,
    origin: AIGenerationFailureOrigin,
  ) => {
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
      properties: { ...properties, ...origin },
    });
  };

  const modelFields = (
    resolvedModelInfo: ResolvedTanStackTextModelInfo | null,
  ) =>
    resolvedModelInfo
      ? {
          model: resolvedModelInfo.modelId,
          model_key_source: resolvedModelInfo.keySource,
          provider: resolvedModelInfo.provider,
          ...(resolvedModelInfo.region
            ? { region: resolvedModelInfo.region }
            : {}),
        }
      : {};

  // When a served request started; `serveSend` records it as the request's
  // first send opens, before any verdict reads it.
  // A request's latency runs from its scope's opening; a send of a request
  // opened without one runs from its first send.
  const openRequest = (request: ProviderRequestIdentity) => {
    const { startedAt } = family.requests;
    if (!startedAt.has(request)) {
      startedAt.set(request, monotonic());
    }
  };

  const requestStartedAt = (request: ProviderRequestIdentity): number =>
    family.requests.startedAt.get(request) ??
    panic("A served request records when it started");

  const captureRequestEnding = ({
    attempt,
    ending,
    send,
  }: {
    attempt: ProviderAttempt;
    ending: RequestEnding;
    send: SendRecord;
  }) => {
    switch (ending.type) {
      case "failed":
        captureRequestFailed(ending.properties, {
          failure_origin: "model_run",
          attempts: attempt.number,
        });
        return;
      case "cancelled":
        analytics.capture({
          distinctId,
          ...groups,
          event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
          properties: {
            ...pickSafeMetadata(config.properties),
            attempts: attempt.number,
            feature: config.feature,
            latency_bucket: bucketLatency(
              (monotonic() - requestStartedAt(attempt.request)) / ONE_SECOND_MS,
            ),
            ...modelFields(resolveAnalyticsModelInfo()),
          },
        });
        return;
      case "completed": {
        const finished =
          send.outcome?.type === "finished" ? send.outcome : undefined;
        // Sum of every iteration's reported usage. TanStack's `onFinish`
        // usage is the LAST iteration's only (`finishedEvent` resets per
        // iteration); it is the fallback for a run whose provider never
        // reached `onUsage`. A request whose provider reported neither
        // still completed.
        const totals =
          send.run?.usageReported === true ? send.run.usage : finished?.usage;
        analytics.capture({
          distinctId,
          ...groups,
          event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
          properties: {
            ...pickSafeMetadata(config.properties),
            attempts: attempt.number,
            feature: config.feature,
            latency_bucket: bucketLatency(
              (monotonic() - requestStartedAt(attempt.request)) / ONE_SECOND_MS,
            ),
            ...modelFields(resolveAnalyticsModelInfo()),
            tool_count_bucket: bucketCount(send.run?.toolCount ?? 0),
            ...(totals === undefined
              ? {}
              : {
                  input_tokens_bucket: bucketTokenCount(totals.promptTokens),
                  output_tokens_bucket: bucketTokenCount(
                    totals.completionTokens,
                  ),
                  total_tokens_bucket: bucketTokenCount(totals.totalTokens),
                }),
          },
        });
        return;
      }
      default:
        ending satisfies never;
        panic("Unhandled request ending");
    }
  };

  // The request's signal fired and ended it: a deadline fails it, any other
  // abort is its caller's cancellation. Described only where it decides the
  // ending, so a request that completed logs no deadline.
  const abortEnding = (
    request: ProviderRequestIdentity,
    signal: AbortSignal,
  ): RequestEnding => {
    const deadline = deadlineCutOf(signal.reason);
    return deadline === null
      ? { type: "cancelled" }
      : {
          type: "failed",
          properties: describeFailure({
            error: deadline,
            run: undefined,
            startedAt: requestStartedAt(request),
          }),
        };
  };

  // How a request ended. Its last send's hooks say what the send was, with
  // the provider's own detail; the scope says how the request let go of it,
  // which decides wherever no hook did: a failure before the engine ran, an
  // answer no hook finished, a failure after the send answered.
  const requestEnding = ({
    attempt,
    end,
    send,
  }: {
    attempt: ProviderAttempt;
    end: ProviderRequestEnd;
    send: SendRecord;
  }): RequestEnding => {
    const { outcome } = send;
    const { request } = attempt;
    const signal =
      request.abortSignal?.aborted === true ? request.abortSignal : undefined;
    // A failure the abort caused ends the request as the abort does; any
    // other failure (one that merely ended as the signal fired) is its own.
    const ownFailure =
      end.type === "threw" &&
      !(signal !== undefined && abortCaused(end.error, signal));
    if (outcome !== undefined) {
      switch (outcome.type) {
        case "failed":
          return { type: "failed", properties: outcome.properties };
        // A request that fails while it reads its send (an answer that
        // breaks its schema) stops reading, which cancels the send: the
        // request's own failure ended it.
        case "cancelled":
          if (ownFailure) {
            break;
          }
          return { type: "cancelled" };
        case "finished":
          break;
        default:
          outcome satisfies never;
          return panic("Unhandled send outcome");
      }
    }
    switch (end.type) {
      case "threw":
        return signal !== undefined && !ownFailure
          ? abortEnding(request, signal)
          : {
              type: "failed",
              properties: describeFailure({
                error: end.error,
                run: send.run,
                startedAt: requestStartedAt(request),
              }),
            };
      case "returned":
        return outcome === undefined && signal !== undefined
          ? abortEnding(request, signal)
          : { type: "completed" };
      // The reader let go before the stream ended: unless the send had
      // finished, the request ended without an answer it read.
      case "closed":
        if (outcome !== undefined) {
          return { type: "completed" };
        }
        return signal === undefined
          ? { type: "cancelled" }
          : abortEnding(request, signal);
      default:
        end satisfies never;
        return panic("Unhandled request end");
    }
  };

  // Runs from the request that owns the send, inside its retry loop: a fault
  // here is reported, never thrown in place of the request's own outcome.
  const captureSendVerdict = ({
    attempt,
    send,
    verdict,
  }: {
    attempt: ProviderAttempt;
    send: SendRecord;
    verdict: ProviderAttemptVerdict;
  }) => {
    const captured = Result.try({
      try: () => {
        // A cancelled send is never sent again; a failed one goes on as its
        // request's attempt.
        const captureRetriedSend = () => {
          if (send.outcome?.type === "failed") {
            analytics.capture({
              distinctId,
              ...groups,
              event: SERVER_ANALYTICS_EVENTS.aiGenerationAttemptFailed,
              properties: {
                ...send.outcome.properties,
                attempt: attempt.number,
              },
            });
          }
        };
        switch (verdict.type) {
          case "retried":
            captureRetriedSend();
            return;
          case "final":
            captureRequestEnding({
              attempt,
              ending: requestEnding({ attempt, end: verdict.end, send }),
              send,
            });
            return;
          case "abandoned": {
            captureRetriedSend();
            // The request ended in its wait to resend (a cancellation, a
            // deadline): that end is the request's own, not the waited send's.
            const waited: SendRecord = { outcome: undefined, run: undefined };
            captureRequestEnding({
              attempt,
              ending: requestEnding({
                attempt,
                end: verdict.end,
                send: waited,
              }),
              send: waited,
            });
            return;
          }
          default:
            verdict satisfies never;
            panic("Unhandled provider attempt verdict");
        }
      },
      catch: (error) => error,
    });
    if (Result.isError(captured)) {
      observeFailure(captured.error, {
        sink: VERDICT_RECORD_FAILED,
        ctx: {
          feature: config.feature,
          source: "analytics.tanstack_ai",
          traceId: config.traceId,
        },
      });
    }
  };

  // Registers a send of a request this family serves: its request records
  // its end from its scope, on its send's verdict.
  const serveSend = (attempt: ProviderAttempt, send: SendRecord) => {
    openRequest(attempt.request);
    attempt.onVerdict((verdict) => {
      captureSendVerdict({ attempt, send, verdict });
    });
  };

  const captureRefusal = (error: unknown) => {
    captureRequestFailed(
      failureProperties({
        error,
        failureReason: "validation",
        failureKind: "unknown",
        providerStatus: undefined,
        resolvedModelInfo: resolveAnalyticsModelInfo(),
        startedAt: createdAt,
      }),
      { failure_origin: "outside_run" },
    );
  };

  // A failure's properties, logged once as it is described.
  function describeFailure({
    error,
    run,
    startedAt,
  }: {
    error: unknown;
    run: RunAnalyticsState | undefined;
    /** Where the failure's latency runs from, on `monotonic`. */
    startedAt: number;
  }): AIGenerationFailureProperties {
    const resolvedModelInfo = resolveAnalyticsModelInfo();

    // Classified kinds (quota, billing, retired model, provider outage) are
    // expected operational states of an upstream account, and a sub-500
    // `HandlerError` is a configuration state this service raised itself, so
    // both log at WARN and stay out of the exception sink; an unanticipated
    // shape is the only one logged at ERROR and reported as a defect. The
    // request layer draws the same line in `safeErrorTelemetryDisposition`:
    // an answered outcome the caller can act on is not a fault, and routing
    // it to `$exception` buries real ones. The request's failed event still
    // records every failure, so the rate of an operational state stays
    // visible. Same split as `reportStreamFailure` in the chat stream
    // handler.
    // The status is what names an anticipated failure once `ai.error_kind`
    // cannot, and a number carries no request content. `providerStatusFields`
    // carries the provider's own status for the same reason, and separates a
    // status this code does not map from a failure that carried none at all;
    // without it an `unknown` kind is indistinguishable between the two.
    // The AI boundary: naming the failure also classifies it for the shadow
    // grade the record carries.
    const kind = classifyAIBoundaryFailure(
      error,
      kindWithProviderSetup(
        classifyAIError(error),
        resolvedModelInfo === null
          ? undefined
          : createProviderDiagnostic({
              model: resolvedModelInfo,
              evidence: error,
            }),
      ),
    );
    const providerStatus = providerStatusFields(error)["error.provider.status"];
    // A failure caught outside the run (a caller's own catch) has no run
    // state; a refused finish carries the finish on the error instead.
    const refusedFinish =
      error instanceof ModelRunError ? error.finish : undefined;
    const finishReason = run?.finishReason ?? refusedFinish?.finish;
    const providerStopReason =
      run?.providerStopReason ?? refusedFinish?.providerStopReason;
    const attributes = sanitizeErrorAttributesForOutput({
      "error.type": errorTag(error),
      "ai.error_kind": sanitizeHandoffDiagnosticText(
        sanitizeQueryErrorText(kind),
      ),
      "ai.feature": config.feature,
      ...(typeof finishReason === "string"
        ? { "ai.finish_reason": finishReason }
        : {}),
      ...(providerStopReason === undefined
        ? {}
        : { "ai.provider_stop_reason": providerStopReason }),
      ...(run?.outputTokens !== undefined
        ? { "ai.output_tokens": run.outputTokens }
        : {}),
      ...(HandlerError.is(error)
        ? { "error.status_code": Number(sanitizeErrorForOutput(error.status)) }
        : {}),
      ...(resolvedModelInfo
        ? {
            "ai.provider": resolvedModelInfo.provider,
            "ai.model": resolvedModelInfo.modelId,
          }
        : {}),
      ...providerStatusFields(error),
    });
    if (isAnticipatedAIFailure(error, kind)) {
      logger.warn("tanstack_ai.generation.failed", attributes);
    } else {
      logger.error("tanstack_ai.generation.failed", attributes);
      captureTelemetryError(
        error,
        handlerErrorContext(`analytics.generation.${config.feature}.${kind}`, {
          feature: config.feature,
          organization_id: analyticsOrganizationId ?? "",
          trace_id: config.traceId,
        }),
      );
    }

    return failureProperties({
      error,
      failureReason:
        run === undefined &&
        HandlerError.is(error) &&
        error.status < HTTP_SERVER_ERROR_MIN
          ? "validation"
          : "provider",
      failureKind: kind,
      providerStatus,
      resolvedModelInfo,
      startedAt,
    });
  }

  // Standard-schema failure record for LLM observability: the error class
  // name only, never the message. See the completion-side capture for the
  // privacy contract. It closes the model call it records.
  const captureFailedCall = ({
    durationMs,
    error,
    run,
  }: {
    /** The middleware's measured duration of the provider call. */
    durationMs: number;
    error: unknown;
    run: RunAnalyticsState | undefined;
  }) => {
    if (run) {
      run.call = { type: "recorded" };
    }
    const resolvedModelInfo = resolveAnalyticsModelInfo();
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGeneration,
      properties: {
        $ai_error: errorTag(error),
        $ai_is_error: true,
        $ai_latency: durationMs / ONE_SECOND_MS,
        $ai_trace_id: config.traceId,
        feature: config.feature,
        ...(run?.failedCallUsage
          ? {
              $ai_input_tokens: run.failedCallUsage.promptTokens,
              $ai_output_tokens: run.failedCallUsage.completionTokens,
            }
          : {}),
        ...(resolvedModelInfo
          ? {
              $ai_model: resolvedModelInfo.modelId,
              $ai_provider: resolvedModelInfo.provider,
            }
          : {}),
      },
    });
  };

  // A caller's own catch. Every request records its own end from its scope,
  // so a failure that names a request, or a generation that opened one,
  // records nothing here. Any other failure (a generation's deadline before
  // it opened a request, a failure outside every request) is one request that
  // sent nothing: it is recorded once, and named by that request from here,
  // so a second report of it, or of an error wrapping it, records nothing.
  const captureCaughtError = (error: unknown) => {
    // Nothing could run the action, so no model was asked: the state of the
    // member's computer is no failed request.
    if (error instanceof ActionUnavailableError) {
      return;
    }
    if (providerRequestOf(error) !== undefined) {
      return;
    }
    const generation = providerGenerationOf(error);
    if (generation !== undefined && generation.opened > 0) {
      return;
    }
    bindFailureToRequest(error, unsentProviderRequest());
    // No scope opened it: it measures from the callbacks' creation, the
    // nearest start it has.
    recordUnsentFailure(error, createdAt);
  };

  // A request that failed before any send: its one end and nothing more. A
  // call record (`aiGeneration`) stands for a model call that reached the
  // adapter, and this request made none.
  const recordUnsentFailure = (error: unknown, startedAt: number) => {
    captureRequestFailed(
      describeFailure({ error, run: undefined, startedAt }),
      {
        failure_origin: "outside_run",
      },
    );
  };

  // A request's scope ended before its first send:
  // - it threw an error its signal's abort caused: the abort ended it, as the
  //   reason says (a deadline fails it, any other abort cancels it after no
  //   sends);
  // - it threw any other error: it failed outside any run, with that error,
  //   even when the signal fired as it ended;
  // - it returned, or its reader closed it: after its signal fired, the
  //   abort ended it; unaborted, no model request happened, so nothing is
  //   recorded.
  //
  // Runs from the request's scope as it ends: a fault here is reported,
  // never thrown in place of the request's own outcome.
  const captureUnsentEnd = (ended: UnsentRequestEnd) => {
    const captured = Result.try({
      try: () => {
        recordUnsentEnd(ended);
      },
      catch: (error) => error,
    });
    if (Result.isError(captured)) {
      observeFailure(captured.error, {
        sink: VERDICT_RECORD_FAILED,
        ctx: {
          feature: config.feature,
          source: "analytics.tanstack_ai",
          traceId: config.traceId,
        },
      });
    }
  };

  const recordUnsentEnd = ({ end, abortSignal, request }: UnsentRequestEnd) => {
    const signal = abortSignal?.aborted === true ? abortSignal : undefined;
    const startedAt = requestStartedAt(request);
    switch (end.type) {
      case "threw":
        if (signal !== undefined && abortCaused(end.error, signal)) {
          recordUnsentAbort(signal, startedAt);
          return;
        }
        recordUnsentFailure(end.error, startedAt);
        return;
      case "returned":
      case "closed":
        if (signal !== undefined) {
          recordUnsentAbort(signal, startedAt);
        }
        return;
      default:
        end satisfies never;
        panic("Unhandled request end");
    }
  };

  const recordUnsentAbort = (signal: AbortSignal, startedAt: number) => {
    const deadline = deadlineCutOf(signal.reason);
    if (deadline !== null) {
      recordUnsentFailure(deadline, startedAt);
      return;
    }
    captureUnsentCancellation(startedAt);
  };

  const captureUnsentCancellation = (startedAt: number) => {
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGenerationCancelled,
      properties: {
        ...pickSafeMetadata(config.properties),
        attempts: 0,
        feature: config.feature,
        latency_bucket: bucketLatency(
          (monotonic() - startedAt) / ONE_SECOND_MS,
        ),
        ...modelFields(resolveAnalyticsModelInfo()),
      },
    });
  };

  /** A model call that answered: its usage, when it reported any. */
  type SuccessfulCall = {
    ctx: ChatMiddlewareContext;
    durationMs: number;
    usage: TokenUsage | undefined;
  };

  // The standard $ai_* schema feeds the analytics platform's LLM
  // observability product: one `$ai_generation` per model call, correlated
  // by `$ai_trace_id`. Captured from `onUsage` (once per iteration that
  // reports usage) rather than from `onFinish`: a run that pauses at an
  // interrupt (client tool, approval) reaches no terminal hook at all, and
  // `onFinish` only carries the last iteration's usage; a call that reports
  // none is recorded once it can no longer (`ModelCallRecord`). Privacy mode by
  // construction: model, token counts, latency, and trace correlation only —
  // prompt and completion content never leave the service.
  const captureGeneration = ({
    ctx,
    durationMs,
    modelInfo: resolvedModelInfo,
    usage,
  }: SuccessfulCall & { modelInfo: ResolvedTanStackTextModelInfo }) => {
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGeneration,
      properties: {
        // A call that reported no usage is recorded without counts, never
        // with invented ones.
        ...(usage === undefined
          ? {}
          : {
              $ai_input_tokens: usage.promptTokens,
              $ai_output_tokens: usage.completionTokens,
            }),
        $ai_latency: durationMs / ONE_SECOND_MS,
        $ai_model: resolvedModelInfo.modelId,
        $ai_provider: resolvedModelInfo.provider,
        $ai_span_id: `${ctx.runId}:${ctx.iteration}`,
        $ai_trace_id: config.traceId,
        feature: config.feature,
      },
    });
  };

  const captureSuccessfulCall = (call: SuccessfulCall): void => {
    const resolvedModelInfo = resolveAnalyticsModelInfo();
    if (!resolvedModelInfo) {
      return;
    }
    const captured = Result.try({
      try: () => captureGeneration({ ...call, modelInfo: resolvedModelInfo }),
      catch: (error) => error,
    });
    if (Result.isError(captured)) {
      captureTelemetryError(
        captured.error,
        handlerErrorContext("analytics.meterUsage.captured_error", {
          source: "analytics.tanstack_ai",
          trace_id: config.traceId,
        }),
      );
    }
  };

  const flushPendingGeneration = (run: RunAnalyticsState): void => {
    const pending = run.pendingGeneration;
    run.pendingGeneration = null;
    if (pending) {
      run.call = { type: "recorded" };
      captureSuccessfulCall({
        ctx: pending.ctx,
        durationMs: monotonic() - pending.iterationStartedAt,
        usage: pending.usage,
      });
    }
  };

  // The record of a call that answered without reporting usage, once nothing
  // more can report it.
  const recordAnsweredCall = (run: RunAnalyticsState): void => {
    const { call } = run;
    if (call.type !== "answered") {
      return;
    }
    run.call = { type: "recorded" };
    captureSuccessfulCall({
      ctx: call.ctx,
      durationMs: call.durationMs,
      usage: undefined,
    });
  };

  // A fault here must never propagate into the provider stream and take
  // the process down with it. Metering and observability are isolated so
  // an analytics fault cannot drop a billable usage event. A bug loses
  // that one event and reports it; it never loses the server.
  const meterUsage = ({
    answeredModelId,
    ctx,
    source,
    usage,
  }: {
    answeredModelId: string | undefined;
    ctx: ChatMiddlewareContext;
    source: UsageSource;
    usage: TokenUsage;
  }): void => {
    const resolvedModelInfo = resolveAnalyticsModelInfo();
    if (!resolvedModelInfo) {
      return;
    }
    const run = runState(ctx);
    const usageSnapshot = Result.try({
      try: () => ({
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
      }),
      catch: (error) => error,
    });
    if (Result.isError(usageSnapshot)) {
      // The payload itself is unreadable: neither side effect can use it.
      captureTelemetryError(
        usageSnapshot.error,
        handlerErrorContext("analytics.meterUsage.usageSnapshot_error", {
          source: "usage.tanstack_ai",
          trace_id: config.traceId,
        }),
      );
      return;
    }
    const usageCallIndex = run.usageCalls++;
    run.outputTokens = usageSnapshot.value.completionTokens;
    run.usage.promptTokens += usageSnapshot.value.promptTokens;
    run.usage.completionTokens += usageSnapshot.value.completionTokens;
    run.usage.totalTokens += usageSnapshot.value.totalTokens;
    run.usageReported = true;
    if (config.promptCacheSurface !== undefined) {
      const promptTokens = Result.try({
        try: () =>
          normalizeProviderPromptTokens({
            provider: resolvedModelInfo.provider,
            modelId: resolvedModelInfo.modelId,
            promptTokens: usage.promptTokens,
            cacheReadTokens: usage.promptTokensDetails?.cachedTokens ?? 0,
            cacheWriteTokens: usage.promptTokensDetails?.cacheWriteTokens ?? 0,
          }),
        catch: (error) => error,
      });
      // A payload that cannot be normalized is reported once, by the metering
      // below, which normalizes the same usage; the metric skips the call.
      if (Result.isOk(promptTokens)) {
        // Per model call rather than per run: a run parked at an approval or
        // a client tool reaches no terminal hook, and its calls count too.
        const { cacheReadTokens, cacheWriteTokens, uncachedInputTokens } =
          promptTokens.value;
        emitPromptCacheMetric({
          cachedInputTokens: cacheReadTokens,
          inputTokens: uncachedInputTokens + cacheReadTokens + cacheWriteTokens,
          provider: resolvedModelInfo.provider,
          surface: config.promptCacheSurface,
        });
      }
    }

    const metering = config.usageMetering;
    if (metering) {
      const consumptionArgs = Result.try({
        try: () => {
          const { uncachedInputTokens, cacheReadTokens, cacheWriteTokens } =
            normalizeProviderPromptTokens({
              provider: resolvedModelInfo.provider,
              modelId: resolvedModelInfo.modelId,
              promptTokens: usage.promptTokens,
              cacheReadTokens: usage.promptTokensDetails?.cachedTokens ?? 0,
              cacheWriteTokens:
                usage.promptTokensDetails?.cacheWriteTokens ?? 0,
            });
          const charged = family.billedSlots.get(ctx.runId) ?? 0;
          const repeatedSlot = usageCallIndex < charged;
          if (!repeatedSlot) {
            family.billedSlots.set(ctx.runId, usageCallIndex + 1);
          }
          return {
            answeredModelId,
            cacheReadTokens,
            cacheWriteTokens,
            completionTokens: usage.completionTokens,
            config,
            repeatedSlot,
            modelInfo: resolvedModelInfo,
            reportedTokens: adapterTokenCounts({
              input: usage.promptTokens,
              output: usage.completionTokens,
              cacheRead: usage.promptTokensDetails?.cachedTokens,
              cacheWrite: usage.promptTokensDetails?.cacheWriteTokens,
              reasoning: usage.completionTokensDetails?.reasoningTokens,
            }),
            usageId: Bun.randomUUIDv7(),
            serviceTier: usageServiceTierFromModelOptions({
              fallback: metering.serviceTier,
              modelOptions: ctx.modelOptions,
            }),
            uncachedInputTokens,
          };
        },
        catch: (error) => error,
      });
      if (Result.isError(consumptionArgs)) {
        captureTelemetryError(
          consumptionArgs.error,
          handlerErrorContext("analytics.meterUsage.consumptionArgs_error", {
            source: "usage.tanstack_ai",
            trace_id: config.traceId,
          }),
        );
      } else {
        const consumption = (async () => {
          const recorded = await Result.tryPromise({
            try: async () =>
              await recordTanStackConsumption(consumptionArgs.value),
            catch: (error) => error,
          });
          if (Result.isError(recorded)) {
            // A rejected deferred settles inside the stream lifecycle;
            // capture it here so it cannot surface as an unhandled
            // rejection there.
            captureTelemetryError(
              recorded.error,
              handlerErrorContext("analytics.consumption", {
                organization_id: metering.organizationId,
                source: "usage.tanstack_ai",
                trace_id: config.traceId,
              }),
            );
          }
        })();
        ctx.defer(consumption);
      }
    }

    // A failed call's one generation record is the failure's, which carries
    // these counts.
    if (source === "failed-call") {
      run.failedCallUsage = {
        promptTokens: usageSnapshot.value.promptTokens,
        completionTokens: usageSnapshot.value.completionTokens,
      };
      return;
    }
    if (source === "pending-call") {
      // A second billable call can share an iteration (for example a retry).
      // Flush its predecessor instead of deduplicating by the iteration id.
      flushPendingGeneration(run);
      run.pendingGeneration = {
        ctx: { ...ctx },
        iterationStartedAt: run.iterationStartedAt,
        usage: usageSnapshot.value,
      };
      // Its record waits for the call's end, which may yet fail.
      run.call = { type: "open" };
      return;
    }
    run.call = { type: "recorded" };
    captureSuccessfulCall({
      ctx,
      durationMs: monotonic() - run.iterationStartedAt,
      usage,
    });
  };

  const captureDesktopGeneration = ({
    usage,
    runId,
    harness,
    model,
    latencyMs,
  }: DesktopGeneration) => {
    if (config.usageMetering) {
      recordDesktopUsage({
        metering: config.usageMetering,
        usage,
        modelTask: modelLookupLabel(analyticsModelLookup(config)),
        model,
        runId,
        traceId: config.traceId,
      });
    }
    // The same privacy contract as a cloud generation: model, latency and
    // trace only, never the prompt or the answer. No cost: the member's own
    // subscription served it.
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGeneration,
      properties: {
        $ai_latency: latencyMs / ONE_SECOND_MS,
        $ai_model: model,
        $ai_provider: `desktop:${harness}`,
        $ai_trace_id: config.traceId,
        feature: config.feature,
        executor: "desktop",
      },
    });
  };

  return {
    captureError: captureCaughtError,
    captureUnsentEnd,
    openRequest,
    captureDesktopGeneration,
    captureRefusal,
    forModel: (model) => createFamilyMember(family, config, model),
    usageMetering: config.usageMetering,
    middlewareFor: (attempt) => {
      const send: SendRecord = { outcome: undefined, run: undefined };
      // The send's adapter calls before its run's current model call: each
      // model call (a tool loop's next iteration, structured finalization)
      // starts here, and reached the provider once the count passes it. A
      // call that failed before it reached the adapter made no model call,
      // so it has no call record.
      let adapterCallsBefore = 0;
      const startModelCall = () => {
        adapterCallsBefore = attempt.adapterCalls();
      };
      // Whether a send's failure or abort cut a model call that reached the
      // adapter and has no record yet.
      const cutCallAwaitsRecord = (run: RunAnalyticsState | undefined) =>
        attempt.adapterCalls() > adapterCallsBefore &&
        callAwaitsFailureRecord(run);
      // A run parked at an interrupt reaches no terminal hook: its answered
      // call is recorded when its request lets go of it, before the
      // request's own record.
      attempt.onVerdict(() => {
        if (send.run !== undefined) {
          recordAnsweredCall(send.run);
        }
      });
      serveSend(attempt, send);
      // This send's run: every hook reads it here, so the send's record
      // holds the run its request ends on.
      const sendRun = (ctx: ChatMiddlewareContext) => {
        const run = runState(ctx);
        send.run = run;
        return run;
      };
      const takeSendRun = (ctx: ChatMiddlewareContext) => {
        const run = takeFailedRun(ctx);
        send.run = run ?? send.run;
        return run;
      };
      // A send cut by a deadline failed; any other abort is its caller's
      // cancellation, which ends the request without failing it. A model
      // call the abort cut records the abort; one that had ended (an abort
      // while a tool runs) already has its record.
      const endSendByAbort = ({
        durationMs,
        reason,
        run,
      }: {
        durationMs: number;
        reason: unknown;
        run: RunAnalyticsState | undefined;
      }) => {
        const deadline = deadlineCutOf(reason);
        if (run !== undefined) {
          recordAnsweredCall(run);
        }
        if (cutCallAwaitsRecord(run)) {
          captureFailedCall({
            durationMs,
            error:
              deadline ??
              new AIGenerationCancelledError({
                message: SEND_CANCELLED_MESSAGE,
                cause: reason,
              }),
            run,
          });
        }
        send.outcome =
          deadline === null
            ? { type: "cancelled" }
            : {
                type: "failed",
                properties: describeFailure({
                  error: deadline,
                  run,
                  startedAt: requestStartedAt(attempt.request),
                }),
              };
      };
      return {
        name: "stella-tanstack-analytics",
        // Iterations delimit model turns, while retries can report several
        // billable calls within one iteration. Usage is never deduplicated by
        // iteration (the run-level duration spans every iteration and tool).
        onIteration: (ctx) => {
          startModelCall();
          const run = sendRun(ctx);
          run.iterationStartedAt = monotonic();
          run.finishReason = null;
          run.providerStopReason = undefined;
          run.outputTokens = undefined;
          run.failedCallUsage = null;
          recordAnsweredCall(run);
          run.call = { type: "open" };
        },
        onStructuredOutputConfig: (ctx) => {
          startModelCall();
          const run = sendRun(ctx);
          flushPendingGeneration(run);
          recordAnsweredCall(run);
          run.failedCallUsage = null;
          run.finishReason = null;
          run.providerStopReason = undefined;
          run.outputTokens = undefined;
          run.call = { type: "open" };
        },
        onChunk: (ctx, chunk) => {
          if (chunk.type === EventType.RUN_FINISHED) {
            const run = sendRun(ctx);
            run.finishReason = finishReasonOf(chunk);
            run.providerStopReason = recordedStopReasonOf(chunk);
            flushPendingGeneration(run);
            if (run.call.type === "open") {
              // The usage the engine reports next records it.
              run.call = {
                type: "answered",
                ctx: { ...ctx },
                durationMs: monotonic() - run.iterationStartedAt,
              };
            }
          }
          // v1 calls onUsage for failed calls too. Keep error attribution here;
          // billing and cache metrics have one owner in onUsage.
          if (chunk.type === EventType.RUN_ERROR) {
            const run = sendRun(ctx);
            if (run.call.type === "open") {
              run.call = { type: "failed" };
            }
            run.runErrorDetail =
              chunk.rawEvent ?? providerErrorBody(chunk.message);
            const usage =
              tokenUsageFromTerminalChunk(chunk) ??
              run.pendingGeneration?.usage;
            if (usage !== undefined) {
              run.failedCallUsage = {
                promptTokens: usage.promptTokens,
                completionTokens: usage.completionTokens,
              };
            }
            run.pendingGeneration = null;
          }
        },
        onAfterToolCall: (ctx) => {
          sendRun(ctx).toolCount += 1;
        },
        // A run that ends before it calls the provider opened no send and
        // made no model call: its request records that end from its scope.
        onAbort: (ctx, { duration }) => {
          const run = takeSendRun(ctx);
          if (attempt.adapterCalls() === 0) {
            return;
          }
          endSendByAbort({
            durationMs: duration,
            reason: ctx.signal?.reason,
            run,
          });
        },
        onError: (ctx, { duration, error }) => {
          const run = takeSendRun(ctx);
          // The SDK rethrows this error to the caller, whose catch reports
          // it.
          bindFailureToRequest(error, attempt.request);
          if (attempt.adapterCalls() === 0) {
            return;
          }
          // The SDK routes a rejection the abort caused (an adapter call the
          // signal cut) here and skips `onAbort`: it ends the send as the
          // abort does.
          if (ctx.signal?.aborted === true && abortCaused(error, ctx.signal)) {
            endSendByAbort({
              durationMs: duration,
              reason: ctx.signal.reason,
              run,
            });
            return;
          }
          const failure = withRunErrorDetail(error, run?.runErrorDetail);
          if (run !== undefined) {
            recordAnsweredCall(run);
          }
          if (cutCallAwaitsRecord(run)) {
            captureFailedCall({ durationMs: duration, error: failure, run });
          }
          send.outcome = {
            type: "failed",
            properties: describeFailure({
              error: failure,
              run,
              startedAt: requestStartedAt(attempt.request),
            }),
          };
        },
        onFinish: (ctx, { usage }) => {
          const run = runs.get(ctx.runId);
          if (attempt.adapterCalls() === 0) {
            runs.delete(ctx.runId);
            return;
          }
          if (run) {
            flushPendingGeneration(run);
            recordAnsweredCall(run);
            send.run = run;
          }
          runs.delete(ctx.runId);
          send.outcome = { type: "finished", usage };
        },
        onUsage: (ctx, usage) => {
          meterUsage({
            answeredModelId: attempt.answeredModelId(),
            ctx,
            source: usageSourceOf(ctx, sendRun(ctx)),
            usage,
          });
        },
      };
    },
  };
};

/**
 * Callbacks for one feature's model calls. `forModel` binds a request to a
 * resolved model and keeps the family's shared state, so a failure is
 * recorded once whichever member reports it.
 */
export const createTanStackAIAnalyticsCallbacks = ({
  analytics = getServerAnalytics(),
  usageMetering,
  ...config
}: Omit<TanStackAIAnalyticsProps, "usageMetering"> & {
  usageMetering: TanStackAIUsageMetering | "no_member" | "no_organization";
}): TanStackAIFeatureAnalytics =>
  createFamilyMember(
    {
      analytics,
      billedSlots: new Map(),
      requests: { startedAt: new WeakMap() },
    },
    typeof usageMetering === "string" ? config : { ...config, usageMetering },
    undefined,
  );
