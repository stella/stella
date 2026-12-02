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
import type {
  UsageActionType,
  UsageEventLane,
  UsageServiceTier,
} from "@/api/db/schema";
import {
  type ModelLookup,
  modelLookupLabel,
  modelLookupTask,
  type OrgAIConfig,
} from "@/api/lib/ai-config";
import {
  classifyAIBoundaryFailure,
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
import { sanitizeHandoffDiagnosticText } from "@/api/lib/errors/handoff-diagnostics";
import { ModelRunError } from "@/api/lib/errors/provider-call-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import { emitPromptCacheMetric } from "@/api/lib/observability/request-metrics";
import type { PromptCacheMetricSurface } from "@/api/lib/observability/request-metrics";
import {
  getTanStackTextModelInfoById,
  getTanStackTextModelInfoForLookup,
  type ResolvedTanStackTextModelInfo,
  resolveEffectiveServiceTierForProvider,
} from "@/api/lib/tanstack-ai-models";
import { tokenUsageFromTerminalChunk } from "@/api/lib/tanstack-ai-usage";
import { incrementLaneCounter } from "@/api/lib/usage/lane-budget";
import type { ManagedModelTier } from "@/api/lib/usage/managed-model-tier";
import {
  normalizeProviderPromptTokens,
  usageUnitsFromTokens,
} from "@/api/lib/usage/unit-model";
import { recordUsageEvent } from "@/api/lib/usage/usage-ledger";

import { getServerAnalytics } from "./client";
import {
  type AIFailureReason,
  type AnalyticsPrimitive,
  type CountBucket,
  type LatencyBucket,
  type SafeAIAnalyticsMetadata,
  SERVER_ANALYTICS_EVENTS,
  type ServerAnalytics,
  type TokenBucket,
} from "./server-analytics";

type AnalyticsMetadata = Record<string, AnalyticsPrimitive>;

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
};

/** Which model call reported the usage: one that finished, or one whose run
 *  error carried what the provider reported before it failed. */
type UsageSource = "failed-call" | "finished-call" | "pending-call";

export type TanStackAIUsageMetering = {
  actionType: UsageActionType;
  /**
   * Budget this turn settles against, decided at routing time.
   * Omitted = the org pool (every caller before lane routing landed).
   */
  lane?: UsageEventLane;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  serviceTier: UsageServiceTier;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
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
};

export type TanStackAIAnalyticsCallbacks = {
  /** Shared attribution for nested non-generative model calls. */
  readonly usageMetering?: AIUsageMetering | undefined;
  /** Bind one request without changing callbacks shared by concurrent runs. */
  forModel: (
    model: Omit<ResolvedTanStackTextModelInfo, "availability">,
  ) => TanStackAIAnalyticsCallbacks;
  middleware: ChatMiddleware;
  captureError: (error: unknown) => void;
  /**
   * A generation a member's computer answered through its own harness
   * subscription: recorded with provider `desktop:<harness>` and no managed
   * provider cost. Absent where a caller supplies its own callbacks.
   */
  captureDesktopGeneration?: (generation: DesktopGeneration) => void;
};

/** One answer a member's computer produced for an AI action. */
export type DesktopGeneration = {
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
  const restored = new Error(error.message, { cause: detail });
  if ("code" in error) {
    Object.assign(restored, { code: error.code });
  }
  return restored;
};

const recordTanStackConsumption = async ({
  cacheReadTokens,
  cacheWriteTokens,
  completionTokens,
  config,
  usageCallIndex,
  modelInfo,
  runId,
  serviceTier,
  uncachedInputTokens,
}: {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  completionTokens: number;
  config: TanStackAIAnalyticsProps;
  usageCallIndex: number;
  modelInfo: ResolvedTanStackTextModelInfo;
  runId: string;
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
  const { unitsConsumed, rawUsageMicroUnits } = usageUnitsFromTokens({
    actionType: metering.actionType,
    cacheReadTokens,
    cacheWriteTokens,
    isByok: modelInfo.keySource === "byok",
    modelId: modelInfo.modelId,
    outputTokens: completionTokens,
    serviceTier: effectiveServiceTier,
    uncachedInputTokens,
  });

  const lane = metering.lane ?? "pool";
  const result = await metering.safeDb(async (tx) => {
    const recorded = await recordUsageEvent({
      tx,
      actionType: metering.actionType,
      unitsConsumed: lane === "pool" ? unitsConsumed : 0,
      isByok: modelInfo.keySource === "byok",
      lane,
      modelTask: modelLookupLabel(analyticsModelLookup(config)),
      organizationId: metering.organizationId,
      rawUsageMicroUnits,
      serviceTier: effectiveServiceTier,
      idempotencyKey: `${config.traceId}:${runId}:${usageCallIndex}`,
      traceId: config.traceId,
      userId: metering.userId,
      workspaceId: metering.workspaceId,
    });
    // Allowance/fallback consumption settles against the user's lane
    // counter in the SAME transaction as the event, so a crash between
    // the two cannot leave settled work uncounted. Duplicate callbacks
    // dedupe on the event and must not double-increment the counter.
    if (recorded.status === "recorded" && lane !== "pool") {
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
 * root: both report into one ledger, so the failure is recorded once.
 */
type CallbacksFamily = {
  readonly analytics: ServerAnalytics;
  readonly generationFailures: GenerationFailureLedger;
};

/** Failure records the family has made. Only the family root creates it. */
type GenerationFailureLedger = {
  /** A failure of this family has been recorded, from any member. */
  recorded: boolean;
};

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
  const startedAt = performance.now();
  // Per-run state, keyed by `ctx.runId`: one callbacks instance may serve
  // several `chat()` requests (template filling shares one across up to
  // four concurrent field resolutions), so nothing a hook accumulates may
  // live on the closure. Entries are dropped by the terminal hooks; a run
  // that parks at an interrupt keeps its entry for the instance's lifetime.
  const runs = new Map<string, RunAnalyticsState>();
  const runState = (ctx: ChatMiddlewareContext): RunAnalyticsState => {
    const existing = runs.get(ctx.runId);
    if (existing) {
      return existing;
    }
    const now = performance.now();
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

  const captureGenerationFailed = ({
    error,
    failureReason,
    failureKind,
    providerStatus,
    resolvedModelInfo,
  }: {
    error: unknown;
    failureReason: AIFailureReason;
    failureKind: AIErrorKind;
    providerStatus: string | undefined;
    resolvedModelInfo: ResolvedTanStackTextModelInfo | null;
  }) => {
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGenerationFailed,
      properties: {
        ...pickSafeMetadata(config.properties),
        error_message_kind: "non_standard",
        error_type: errorTag(error),
        failure_reason: failureReason,
        failure_kind: failureKind,
        ...(providerStatus === undefined
          ? {}
          : { provider_status: providerStatus }),
        feature: config.feature,
        latency_bucket: bucketLatency(
          (performance.now() - startedAt) / ONE_SECOND_MS,
        ),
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
      },
    });
  };

  const captureRefusal = (error: unknown) => {
    captureGenerationFailed({
      error,
      failureReason: "validation",
      failureKind: "unknown",
      providerStatus: undefined,
      resolvedModelInfo: resolveAnalyticsModelInfo(),
    });
  };

  const captureGenerationError = (
    error: unknown,
    context?: { durationMs: number; run: RunAnalyticsState | undefined },
  ) => {
    // Each middleware terminal hook owns one run, so every failed run is
    // recorded, concurrent ones included. The catch-path fallback has no run
    // identity, and the SDK rethrows a different Error instance: it records
    // only when no member of the family has recorded a failure, since the
    // run that failed may have been bound by `forModel` on a descendant.
    if (context === undefined && family.generationFailures.recorded) {
      return;
    }
    family.generationFailures.recorded = true;
    const resolvedModelInfo = resolveAnalyticsModelInfo();

    // Classified kinds (quota, billing, retired model, provider outage) are
    // expected operational states of an upstream account, and a sub-500
    // `HandlerError` is a configuration state this service raised itself, so
    // both log at WARN and stay out of the exception sink; an unanticipated
    // shape is the only one logged at ERROR and reported as a defect. The
    // request layer draws the same line in `safeErrorTelemetryDisposition`:
    // an answered outcome the caller can act on is not a fault, and routing
    // it to `$exception` buries real ones. The `aiGeneration` events below
    // still record every failure, so the rate of an operational state stays
    // visible. Same split as `reportStreamFailure` in the chat stream
    // handler.
    // The status is what names an anticipated failure once `ai.error_kind`
    // cannot, and a number carries no request content. `providerStatusFields`
    // carries the provider's own status for the same reason, and separates a
    // status this code does not map from a failure that carried none at all;
    // without it an `unknown` kind is indistinguishable between the two.
    // The AI boundary: naming the failure also classifies it for the shadow
    // grade the record carries.
    const kind = classifyAIBoundaryFailure(error);
    const providerStatus = providerStatusFields(error)["error.provider.status"];
    // A failure caught outside the run (a caller's own catch) has no run
    // state; a refused finish carries the finish on the error instead.
    const refusedFinish =
      error instanceof ModelRunError ? error.finish : undefined;
    const finishReason = context?.run?.finishReason ?? refusedFinish?.finish;
    const providerStopReason =
      context?.run?.providerStopReason ?? refusedFinish?.providerStopReason;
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
      ...(context?.run?.outputTokens !== undefined
        ? { "ai.output_tokens": context.run.outputTokens }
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

    // Standard-schema failure record for LLM observability: the error class
    // name only, never the message. See the completion-side capture for the
    // privacy contract.
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGeneration,
      properties: {
        $ai_error: errorTag(error),
        $ai_is_error: true,
        // The middleware's measured duration covers only the provider call;
        // the construction-time clock is the catch-path fallback and can
        // include setup work.
        $ai_latency:
          (context?.durationMs ?? performance.now() - startedAt) /
          ONE_SECOND_MS,
        $ai_trace_id: config.traceId,
        feature: config.feature,
        ...(context?.run?.failedCallUsage
          ? {
              $ai_input_tokens: context.run.failedCallUsage.promptTokens,
              $ai_output_tokens: context.run.failedCallUsage.completionTokens,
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

    captureGenerationFailed({
      error,
      failureReason: "provider",
      failureKind: kind,
      providerStatus,
      resolvedModelInfo,
    });
  };

  // The standard $ai_* schema feeds the analytics platform's LLM
  // observability product: one `$ai_generation` per model call, correlated
  // by `$ai_trace_id`. Captured from `onUsage` (once per iteration that
  // reports usage) rather than from `onFinish`: a run that pauses at an
  // interrupt (client tool, approval) reaches no terminal hook at all, and
  // `onFinish` only carries the last iteration's usage. Privacy mode by
  // construction: model, token counts, latency, and trace correlation only —
  // prompt and completion content never leave the service.
  const captureGeneration = ({
    ctx,
    iterationStartedAt,
    modelInfo: resolvedModelInfo,
    usage,
  }: {
    ctx: ChatMiddlewareContext;
    iterationStartedAt: number;
    modelInfo: ResolvedTanStackTextModelInfo;
    usage: TokenUsage;
  }) => {
    analytics.capture({
      distinctId,
      ...groups,
      event: SERVER_ANALYTICS_EVENTS.aiGeneration,
      properties: {
        $ai_input_tokens: usage.promptTokens,
        $ai_latency: (performance.now() - iterationStartedAt) / ONE_SECOND_MS,
        $ai_model: resolvedModelInfo.modelId,
        $ai_output_tokens: usage.completionTokens,
        $ai_provider: resolvedModelInfo.provider,
        $ai_span_id: `${ctx.runId}:${ctx.iteration}`,
        $ai_trace_id: config.traceId,
        feature: config.feature,
      },
    });
  };

  const captureSuccessfulUsage = (
    ctx: ChatMiddlewareContext,
    usage: TokenUsage,
    iterationStartedAt: number,
  ): void => {
    const resolvedModelInfo = resolveAnalyticsModelInfo();
    if (!resolvedModelInfo) {
      return;
    }
    const captured = Result.try({
      try: () =>
        captureGeneration({
          ctx,
          iterationStartedAt,
          modelInfo: resolvedModelInfo,
          usage,
        }),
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
      captureSuccessfulUsage(
        pending.ctx,
        pending.usage,
        pending.iterationStartedAt,
      );
    }
  };

  // A fault here must never propagate into the provider stream and take
  // the process down with it. Metering and observability are isolated so
  // an analytics fault cannot drop a billable usage event. A bug loses
  // that one event and reports it; it never loses the server.
  const meterUsage = (
    ctx: ChatMiddlewareContext,
    usage: TokenUsage,
    source: UsageSource,
  ): void => {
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
          return {
            cacheReadTokens,
            cacheWriteTokens,
            completionTokens: usage.completionTokens,
            config,
            usageCallIndex,
            modelInfo: resolvedModelInfo,
            runId: ctx.runId,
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
      return;
    }
    captureSuccessfulUsage(ctx, usage, run.iterationStartedAt);
  };

  const captureDesktopGeneration = ({
    harness,
    model,
    latencyMs,
  }: DesktopGeneration) => {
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
    captureError: captureGenerationError,
    captureDesktopGeneration,
    captureRefusal,
    forModel: (model) => createFamilyMember(family, config, model),
    usageMetering: config.usageMetering,
    middleware: {
      name: "stella-tanstack-analytics",
      // Iterations delimit model turns, while retries can report several
      // billable calls within one iteration. Usage is never deduplicated by
      // iteration (the run-level duration spans every iteration and tool).
      onIteration: (ctx) => {
        const run = runState(ctx);
        run.iterationStartedAt = performance.now();
        run.finishReason = null;
        run.providerStopReason = undefined;
        run.outputTokens = undefined;
        run.failedCallUsage = null;
      },
      onStructuredOutputConfig: (ctx) => {
        const run = runState(ctx);
        flushPendingGeneration(run);
        run.failedCallUsage = null;
        run.finishReason = null;
        run.providerStopReason = undefined;
        run.outputTokens = undefined;
      },
      onChunk: (ctx, chunk) => {
        if (chunk.type === EventType.RUN_FINISHED) {
          const run = runState(ctx);
          run.finishReason = finishReasonOf(chunk);
          run.providerStopReason = recordedStopReasonOf(chunk);
          flushPendingGeneration(run);
        }
        // v1 calls onUsage for failed calls too. Keep error attribution here;
        // billing and cache metrics have one owner in onUsage.
        if (chunk.type === EventType.RUN_ERROR) {
          const run = runState(ctx);
          run.runErrorDetail =
            chunk.rawEvent ?? providerErrorBody(chunk.message);
          const usage =
            tokenUsageFromTerminalChunk(chunk) ?? run.pendingGeneration?.usage;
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
        runState(ctx).toolCount += 1;
      },
      onAbort: (ctx) => {
        runs.delete(ctx.runId);
      },
      onError: (ctx, { duration, error }) => {
        const run = runs.get(ctx.runId);
        if (run?.pendingGeneration) {
          run.failedCallUsage = run.pendingGeneration.usage;
          run.pendingGeneration = null;
        }
        runs.delete(ctx.runId);
        captureGenerationError(withRunErrorDetail(error, run?.runErrorDetail), {
          durationMs: duration,
          run,
        });
      },
      onFinish: (ctx, { duration, usage }) => {
        const run = runs.get(ctx.runId);
        if (run) {
          flushPendingGeneration(run);
        }
        runs.delete(ctx.runId);
        // Sum of every iteration's reported usage. TanStack's `onFinish`
        // usage is the LAST iteration's only (`finishedEvent` resets per
        // iteration); it is the fallback for a run whose provider never
        // reached `onUsage`.
        const totals = run?.usageReported ? run.usage : usage;
        if (!totals) {
          return;
        }
        const resolvedModelInfo = resolveAnalyticsModelInfo();
        if (!resolvedModelInfo) {
          return;
        }

        analytics.capture({
          distinctId,
          ...groups,
          event: SERVER_ANALYTICS_EVENTS.aiGenerationCompleted,
          properties: {
            ...pickSafeMetadata(config.properties),
            feature: config.feature,
            input_tokens_bucket: bucketTokenCount(totals.promptTokens),
            latency_bucket: bucketLatency(duration / ONE_SECOND_MS),
            model: resolvedModelInfo.modelId,
            model_key_source: resolvedModelInfo.keySource,
            output_tokens_bucket: bucketTokenCount(totals.completionTokens),
            provider: resolvedModelInfo.provider,
            ...(resolvedModelInfo.region
              ? { region: resolvedModelInfo.region }
              : {}),
            tool_count_bucket: bucketCount(run?.toolCount ?? 0),
            total_tokens_bucket: bucketTokenCount(totals.totalTokens),
          },
        });
      },
      onUsage: (ctx, usage) => {
        const outcome =
          runState(ctx).failedCallUsage === null
            ? "finished-call"
            : "failed-call";
        meterUsage(
          ctx,
          usage,
          ctx.phase === "structuredOutput" ? "pending-call" : outcome,
        );
      },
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
  ...config
}: TanStackAIAnalyticsProps): TanStackAIFeatureAnalytics =>
  createFamilyMember(
    { analytics, generationFailures: { recorded: false } },
    config,
    undefined,
  );
