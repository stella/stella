import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from "@standard-schema/spec";
import {
  convertSchemaToJsonSchema,
  EventType,
  parsePartialJSON,
} from "@tanstack/ai";
import type {
  AnyTextAdapter,
  ModelMessage,
  RunErrorEvent,
  StructuredOutputPart,
  SystemPrompt,
  TokenUsage,
} from "@tanstack/ai";
import type { OpenAITextProviderOptions } from "@tanstack/ai-openai";
import { panic, Result, TaggedError } from "better-result";
import type { ResponseCreateParams } from "openai/resources/responses/responses";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  getModelDefaultReasoningEffort,
  getOutputTokenLimit,
  REASONING_EFFORTS,
} from "@stll/ai-catalog";
import type {
  ModelOverrideGroup,
  ModelTask,
  OrganizationAIProvider,
  ReasoningEffort,
} from "@stll/ai-catalog";
import { deploymentWireProvider } from "@stll/ai-catalog/deployment-capabilities";
import type { ModelRuntimeTarget } from "@stll/ai-catalog/deployment-capabilities";
import { sleep } from "@stll/concurrency/sleep";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { classifyFailure } from "@stll/errors";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import {
  type AIRequestServiceTier,
  type CachingDecision,
  type ModelLookup,
  modelLookupTask,
  type OrgAIConfig,
} from "@/api/lib/ai-config";
import {
  type AIErrorKind,
  classifyAIError,
  providerErrorBody,
  providerStatusCode,
} from "@/api/lib/ai-error";
import type {
  ChatRunAnalytics,
  TanStackAIAnalyticsCallbacks,
} from "@/api/lib/analytics/tanstack-ai";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import type { AIRequestPolicy } from "@/api/lib/chat/ai-data-policy";
import {
  guardModelMessages,
  guardModelSystemPrompt,
  redactModelSystemPrompt,
} from "@/api/lib/chat/model-ingress-guard";
import type {
  GuardedModelMessages,
  GuardedSystemPrompt,
} from "@/api/lib/chat/model-ingress-guard";
import {
  getManagedOpenRouterConfiguration,
  getManagedOpenRouterCredentialProvider,
  type ManagedOpenRouterCredential,
} from "@/api/lib/chat/openrouter-credential";
import {
  OUTPUT_CEILING_OPTION,
  requestedOutputCeiling,
} from "@/api/lib/chat/output-ceiling";
import {
  checkManagedProviderAvailable,
  MANAGED_PROVIDER_UNAVAILABLE_CODE,
  managedProviderUnavailable,
} from "@/api/lib/chat/provider-data-policy";
import { recordedStopReasonOf } from "@/api/lib/chat/provider-stop-reasons";
import { readOutputCeilingStopAsLength } from "@/api/lib/chat/provider-stream-contract";
import { runFinishedOutcomeOf } from "@/api/lib/chat/run-finished-outcome";
import {
  finishReasonOf,
  generateChatObject,
  streamChatChunks,
  streamChatObject,
} from "@/api/lib/chat/tanstack-chat-runtime";
import type {
  PublicRunFinishedChunk,
  PublicStreamChunk,
  StreamChatChunksOptions,
  TanStackTextFinishReason,
} from "@/api/lib/chat/tanstack-chat-runtime";
import {
  deadlineCutOf,
  ModelDeadlineExceededError,
  ModelOutputIncompleteError,
  ModelOutputInvalidError,
  ModelOutputModeratedError,
  ModelRunError,
  ModelRunUnfinishedError,
  PROVIDER_CALL_ERROR_MESSAGE,
  ProviderCallError,
} from "@/api/lib/errors/provider-call-error";
import type { ModelRunFinish } from "@/api/lib/errors/provider-call-error";
import {
  createProviderCallError,
  providerFailureKind,
  providerRequestIdFrom,
} from "@/api/lib/errors/provider-call-failure";
import {
  bindFailureToGeneration,
  bindFailureToRequest,
  derivedFailure,
  type GenerationHandle,
  type ProviderAttempt,
  type ProviderRequest,
  type ProviderRequestScope,
  streamProviderRequest,
  withProviderRequest,
} from "@/api/lib/errors/provider-request";
import { providerRetryDelay } from "@/api/lib/errors/provider-retry-policy";
import {
  AIGenerationCancelledError,
  ChatEmptyCompletionError,
  ChatLoopDetectedError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { logger } from "@/api/lib/observability/logger";
import { markAiRequest } from "@/api/lib/observability/request-context";
import {
  providerSafeJsonSchemaOptionsForTanStackProvider,
  type ProviderSafeJsonSchemaProjectionOptions,
} from "@/api/lib/provider-safe-json-schema";
import {
  admittedDispatchSignal,
  assertModelDispatchScope,
  type ModelDispatchScope,
} from "@/api/lib/rate-limit/model-dispatch-admission";
import { checkStructuredOutputBudget } from "@/api/lib/structured-output-budget";
import {
  joinLayeredSystemPrompt,
  promptCachingUsesBreakpoints,
  tanStackCacheControl,
} from "@/api/lib/tanstack-ai-caching";
import type { LayeredSystemPrompt } from "@/api/lib/tanstack-ai-caching";
import {
  AZURE_FOUNDRY_FAMILY_RUNTIME,
  configuredContextWindowTokens,
  getStructuredOutputFallbackModelId,
  getTanStackTextModelById,
  getTanStackTextModelForOverrideGroup,
  getTanStackTextModelForTask,
  getTanStackTextModelInfoById,
  getTanStackTextModelInfoForLookup,
  isMockTextAdapter,
  mockAnswersForOrganization,
  modelOutputTokenLimit,
  modelPromptCaching,
  modelRuntimeTarget,
} from "@/api/lib/tanstack-ai-models";
import type {
  ResolvedTanStackTextModel,
  TanStackModelOptions,
} from "@/api/lib/tanstack-ai-models";
import { toTanStackValibotSchema } from "@/api/lib/tanstack-ai-schema";
import { tokenUsageFromTerminalChunk } from "@/api/lib/tanstack-ai-usage";

// Preserve the provider and deployment-family discriminants when selecting options.
type GenerationOptionsModel<
  Model extends ResolvedTanStackTextModel = ResolvedTanStackTextModel,
> = Model extends ResolvedTanStackTextModel
  ? Pick<
      Model,
      | "provider"
      | "modelId"
      | "modelOptions"
      | "deployment"
      | ("deploymentFamily" & keyof Model)
    >
  : never;

type GenerateTanStackInputOptions =
  | {
      messages: ModelMessage[];
      prompt?: never;
    }
  | {
      messages?: never;
      prompt: string;
    };

/**
 * How much of the system prompt this caller authored. Fully server-built
 * prompts fail closed on a tenant id (a hit is a Stella bug); prompts that
 * interpolate document text, model output, or other untrusted content are
 * redacted and reported, because a hit there is a user pasting a workspace
 * URL, not a bug worth a 500.
 */
type SystemPromptOrigin = "server-built" | "embeds-untrusted";

type GenerateTanStackBaseOptions = {
  abortSignal?: AbortSignal | undefined;
  analytics?: TanStackAIAnalyticsCallbacks | undefined;
  /**
   * The bounded generation this call runs in, as `withGenerationDeadline`
   * hands it to its run: the call's requests count as that generation's.
   */
  generation?: GenerationHandle | undefined;
  /**
   * Runs right before every provider request this layer dispatches: the
   * first one, a retry after a provider's stated delay, a standard-tier
   * retry, a repair turn and a fallback model. (A provider SDK's own retries
   * of one dispatched request happen below this layer and do not run it.) A
   * caller whose permission to send can lapse during the call checks it
   * again here. An error stops the call before that request leaves, and the
   * call fails with a `DispatchRefusedError` carrying it, never relabelled
   * or recorded as a model failure.
   */
  beforeEachDispatch?: DispatchCheck | undefined;
  caching: CachingDecision;
  maxOutputTokens?: number | undefined;
  modelId?: string | undefined;
  /** External model-resolution boundary; supplied by focused integration tests. */
  resolveTextModel?:
    | ((
        options: Parameters<typeof resolveTanStackTextModel>[0],
      ) => ResolvedTanStackTextModel | Promise<ResolvedTanStackTextModel>)
    | undefined;
  orgAIConfig: OrgAIConfig | null | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  /** The effort where neither `reasoningEffort` nor the task's mode sets one,
   *  so the provider does not pick its own. */
  reasoningEffortDefault?: ReasoningEffort | undefined;
  task: ModelTask;
  serviceTier: AIRequestServiceTier;
  system?: string | undefined;
  systemPromptOrigin?: SystemPromptOrigin | undefined;
  /**
   * The tenant workspace ids whose raw form must not reach the provider. Every
   * caller states its set (`[]` where the call carries no tenant scope at all,
   * e.g. public-corpus jobs) so the model-ingress guard runs on every request
   * this module dispatches, not only the ones someone remembered to guard.
   */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  temperature?: number | undefined;
} & AIRequestPolicy &
  ModelDispatchScope;

type TanStackTextForTaskOptions = GenerateTanStackBaseOptions &
  GenerateTanStackInputOptions;

/**
 * Which finish a caller accepts as an answer. `require-complete` rejects
 * everything but `stop`. `allow-output-ceiling` also accepts `length`, the
 * finish a run reports when it spends the whole `maxOutputTokens` budget, and
 * still rejects a moderated (`content_filter`), tool-bearing, or unfinished
 * run. No policy returns text from a run that never reported a finish: such
 * text stops wherever the stream did, often mid-word.
 */
export type TanStackTextFinishPolicy =
  "allow-output-ceiling" | "require-complete";

/**
 * A bound on one awaited model call, owned by the call rather than threaded in
 * as an abort signal: a run that outlives it fails as a
 * `ModelDeadlineExceededError`, never as the cancellation an abort signal
 * reads as, so the caller can tell a slow provider from a client that left.
 */
type GenerationDeadlineOption = {
  deadlineMs?: number | undefined;
};

type GenerateTanStackTextForTaskOptions = TanStackTextForTaskOptions &
  GenerationDeadlineOption & {
    finishPolicy: TanStackTextFinishPolicy;
  };

/**
 * The output a structured answer needs, in tokens. The request asks for this
 * much, bounded by what the resolved model can emit at all (its catalog output
 * limit, less any thinking reservation), so a caller states its own need once
 * and no model-specific number lives at a call site. Exclusive with
 * `maxOutputTokens`, which sends a figure as given.
 */
type OutputTokenBudgetOption =
  | { outputTokenBudget?: never }
  | { maxOutputTokens?: never; outputTokenBudget: OutputTokenBudget };

type GenerateTanStackObjectForTaskOptions<TSchema extends v.GenericSchema> =
  TanStackTextForTaskOptions &
    OutputTokenBudgetOption &
    Pick<
      StreamChatChunksOptions,
      "tools" | "agentLoopStrategy" | "middleware"
    > & {
      /** Explicit exception for a generative fallback or provider-path probe. */
      outputMode?: "generative" | undefined;
      outputSchema: TSchema;
    };

type TanStackStructuredOutputPartial<TOutput> = NonNullable<
  StructuredOutputPart<TOutput>["partial"]
>;

export type TanStackStructuredOutputEvent<TOutput> =
  | {
      delta: string;
      type: "delta";
    }
  | {
      delta: string;
      partial: TanStackStructuredOutputPartial<TOutput>;
      raw: string;
      type: "partial";
    }
  | {
      object: TOutput;
      raw: string;
      reasoning?: string | undefined;
      type: "complete";
    };

type ResolveTextModelOptions = {
  abortSignal?: AbortSignal | undefined;
  modelId?: string | undefined;
  orgAIConfig: OrgAIConfig | null | undefined;
  reasoningEffort?: ReasoningEffort | undefined;
  reasoningEffortDefault?: ReasoningEffort | undefined;
} & (
  | { overrideGroup?: undefined; task: ModelTask }
  /** A role an admin picks a model for (`browse`); never with `modelId`. */
  | { modelId?: undefined; overrideGroup: ModelOverrideGroup; task?: undefined }
) &
  AIRequestPolicy &
  ModelDispatchScope;

const CANCELLED_GENERATION_MESSAGE = "AI generation was cancelled";

// Classified as well as caused: the 502 is what the caller answers with, the
// classification is what a failure sink records for it. The signal's reason
// is the innermost cause: the runs it cancelled were aborted with it, so a
// caller's report of this failure names their request.
const cancelledGenerationError = (
  abortSignal: AbortSignal | undefined,
): HandlerError =>
  classifyFailure(
    new HandlerError({
      status: 502,
      code: "internal_error",
      message: CANCELLED_GENERATION_MESSAGE,
      cause: new AIGenerationCancelledError({
        message: CANCELLED_GENERATION_MESSAGE,
        ...(abortSignal?.aborted === true ? { cause: abortSignal.reason } : {}),
      }),
    }),
    "generation_cancelled",
  );

// The model a request dispatches to, resolved inside the request's scope. A
// signal that fires while it resolves ends the request there, before any
// send: its scope records that end, as the signal's reason says.
const resolveDispatchModel = async (
  options: ResolveTextModelOptions &
    Pick<GenerateTanStackBaseOptions, "resolveTextModel">,
  abortSignal: AbortSignal | undefined,
): Promise<ResolvedTanStackTextModel> =>
  await modelBeforeCut(
    (async () =>
      await (options.resolveTextModel ?? resolveTanStackTextModel)(options))(),
    abortSignal,
  );

/**
 * A resolution raced against its request's signal: the signal's cut ends it
 * at once, so a resolver that ignores the signal cannot hold the request's
 * scope open, and a model it resolves later is dropped. The cut is raced
 * first, so a signal that already fired wins over a settled resolution.
 */
const modelBeforeCut = async (
  resolving: Promise<ResolvedTanStackTextModel>,
  abortSignal: AbortSignal | undefined,
): Promise<ResolvedTanStackTextModel> => {
  if (abortSignal === undefined) {
    return await resolving;
  }
  const cut = Promise.withResolvers<never>();
  const onAbort = () => {
    cut.reject(
      deadlineCutOf(abortSignal.reason) ??
        cancelledGenerationError(abortSignal),
    );
  };
  if (abortSignal.aborted) {
    onAbort();
  } else {
    abortSignal.addEventListener("abort", onAbort, { once: true });
  }
  return await Promise.race([cut.promise, resolving]).finally(() => {
    abortSignal.removeEventListener("abort", onAbort);
  });
};

/**
 * A caller's dispatch check refused a request, so nothing was sent. Not a
 * model failure: every recovery step passes it through unchanged and no
 * repair or fallback outcome records it.
 */
export class DispatchRefusedError extends TaggedError("DispatchRefusedError")<{
  message: string;
  /** What the caller's check answered. */
  refusal: unknown;
}> {}

/** What a request scope records: its start, and its end before any send. */
type RequestScopeAnalytics = Pick<
  TanStackAIAnalyticsCallbacks,
  "captureUnsentEnd" | "openRequest"
>;

/**
 * The scope a model request opens with: an end before its first send is
 * recorded by `analytics`, and the request counts as `generation`'s.
 */
export const providerRequestScope = ({
  abortSignal,
  analytics,
  generation,
}: {
  abortSignal: AbortSignal | undefined;
  analytics: RequestScopeAnalytics | undefined;
  generation: GenerationHandle | undefined;
}): ProviderRequestScope => ({
  abortSignal,
  onOpen:
    analytics === undefined
      ? undefined
      : (request) => {
          analytics.openRequest(request);
        },
  onUnsentEnd:
    analytics === undefined
      ? undefined
      : (ended) => {
          const { abortSignal: signal, end } = ended;
          if (
            end.type !== "threw" ||
            !(end.error instanceof DispatchRefusedError)
          ) {
            analytics.captureUnsentEnd(ended);
            return;
          }
          // A caller's refusal is no model failure (`beforeEachDispatch`):
          // the request made no model request and records nothing, unless
          // its deadline fell while the check ran. The caller then receives
          // the deadline failure, which no other owner records, so the
          // request records it as an end its deadline cut.
          if (
            signal?.aborted === true &&
            deadlineCutOf(signal.reason) !== null
          ) {
            analytics.captureUnsentEnd({ ...ended, end: { type: "returned" } });
          }
        },
  generation,
});

/**
 * Resolves a run's model in a request scope of its own, for a caller that
 * builds its run, or decides on one, from the model and so opens the run's
 * scope after it. A resolution that fails, or that `abortSignal` cut, ends
 * the request before any send, once, its error bound to that request; one
 * that succeeds made no model request and records nothing, and the run's own
 * scope records the request's end.
 */
export const resolveRunModel = async ({
  abortSignal,
  analytics,
  generation,
  resolve,
}: {
  abortSignal: AbortSignal | undefined;
  /** The request's analytics before its model is known. */
  analytics: RequestScopeAnalytics | undefined;
  generation: GenerationHandle | undefined;
  resolve: () => Promise<ResolvedTanStackTextModel>;
}): Promise<ResolvedTanStackTextModel> =>
  await withProviderRequest(
    providerRequestScope({ abortSignal, analytics, generation }),
    async () => await modelBeforeCut(resolve(), abortSignal),
  );

/**
 * Bounds a whole generation, model resolution included, by its caller's
 * deadline. The run is raced rather than only signalled: a resolver or an
 * adapter that ignores cancellation still cannot hold the caller past the
 * deadline, which then settles as a `ModelDeadlineExceededError`. The run
 * also receives the deadline as an abort signal, so work that does listen
 * stops with it.
 */
export const withGenerationDeadline = async <T>(
  {
    abortSignal,
    deadlineMs,
  }: GenerationDeadlineOption & { abortSignal?: AbortSignal | undefined },
  run: (
    abortSignal: AbortSignal | undefined,
    /** When the deadline falls, on the `performance.now()` clock. */
    deadlineAt?: number,
    /**
     * This generation, for every request scope opened for it: its deadline
     * error names it, and a caller's catch records that error only when no
     * request opened for it.
     */
    generation?: GenerationHandle,
  ) => Promise<T>,
): Promise<T> => {
  if (deadlineMs === undefined) {
    return await run(abortSignal);
  }
  if (!Number.isInteger(deadlineMs) || deadlineMs <= 0) {
    return panic("A generation deadline must be a positive integer of ms");
  }
  const deadlineAt = performance.now() + deadlineMs;
  const generation: GenerationHandle = { opened: 0 };
  const deadline: { signal: AbortSignal | undefined } = { signal: undefined };
  const settled = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (deadlineSignal) => {
          deadline.signal = deadlineSignal;
          return await run(
            abortSignal === undefined
              ? deadlineSignal
              : AbortSignal.any([abortSignal, deadlineSignal]),
            deadlineAt,
            generation,
          );
        },
        { label: "model generation deadline", timeoutMs: deadlineMs },
      ),
    catch: (error: unknown) => error,
  });
  if (Result.isOk(settled)) {
    return settled.value;
  }
  // This deadline, by identity: a timeout of the caller's, or one another
  // generation forwarded, is the run's own failure.
  if (
    deadline.signal?.aborted === true &&
    settled.error === deadline.signal.reason
  ) {
    throw bindFailureToGeneration(
      new ModelDeadlineExceededError({ cause: settled.error, deadlineMs }),
      generation,
    );
  }
  throw settled.error;
};

const isAbortRejection = ({
  error,
  signal,
}: {
  error: unknown;
  signal: AbortSignal | undefined;
}): boolean =>
  signal?.aborted === true &&
  (error === signal.reason ||
    (error instanceof Error && error.name === "AbortError"));

// How a text run ended, as the chat loop reported it. `unfinished` is a
// stream that closed without a `RUN_FINISHED` at all (a cancellation, or a
// lifecycle regression); `finished` carries the provider's reason, which the
// event leaves optional, so `null` there means the provider reported none.
type TextRunFinish =
  | {
      kind: "finished";
      reason: TanStackTextFinishReason;
      /** The provider's own stop reason, where its table lists it. */
      providerStopReason?: string | undefined;
    }
  | { kind: "unfinished" };

const finishedRunOf = (chunk: PublicRunFinishedChunk): TextRunFinish => {
  const providerStopReason = recordedStopReasonOf(chunk);
  return {
    kind: "finished",
    reason: finishReasonOf(chunk),
    ...(providerStopReason === undefined ? {} : { providerStopReason }),
  };
};

/** How a refused run ended, as its failure records it. */
const modelRunFinishOf = (finish: TextRunFinish): ModelRunFinish => {
  if (finish.kind === "unfinished") {
    return { finish: "unfinished" };
  }
  return {
    finish: finish.reason ?? "none",
    ...(finish.providerStopReason === undefined
      ? {}
      : { providerStopReason: finish.providerStopReason }),
  };
};

/**
 * The typed failure of a run its finish policy refused: an answer cut at its
 * output ceiling, one the provider filtered, or a run that ended without an
 * answer. Each carries the finish it ended with, so a sink records why.
 */
const refusedFinishError = (
  model: Pick<ResolvedTanStackTextModel, "provider" | "keySource">,
  finish: TextRunFinish,
): ModelRunError => {
  const options = { model, finish: modelRunFinishOf(finish) };
  if (finish.kind === "unfinished") {
    return new ModelRunUnfinishedError(options);
  }
  switch (finish.reason) {
    case "length":
      return new ModelOutputIncompleteError(options);
    case "content_filter":
      return new ModelOutputModeratedError(options);
    case "tool_calls":
    case null:
      return new ModelRunUnfinishedError(options);
    case "stop":
      return panic("A refused finish cannot be a clean stop");
    default:
      finish.reason satisfies never;
      return panic(`Unhandled finish reason: ${String(finish.reason)}`);
  }
};

const finishAccepted = (
  finishPolicy: TanStackTextFinishPolicy,
  finish: TextRunFinish,
): boolean => {
  switch (finishPolicy) {
    case "allow-output-ceiling":
      return (
        finish.kind === "finished" &&
        (finish.reason === "stop" || finish.reason === "length")
      );
    case "require-complete":
      return finish.kind === "finished" && finish.reason === "stop";
    default:
      finishPolicy satisfies never;
      return panic(`Unhandled finish policy: ${String(finishPolicy)}`);
  }
};

/**
 * When a failed request is sent again, by `providerRetryDelay`; undefined
 * when it is not. A cancelled run is not retried, and a wait the call's
 * deadline cannot cover is not started: the failure reaches the caller with
 * its stated delay rather than ending as a timeout that forgot it.
 */
const retryDelayWithin = ({
  abortSignal,
  deadlineAt,
  error,
  random,
  retries,
}: {
  abortSignal: AbortSignal | undefined;
  deadlineAt: number | undefined;
  error: unknown;
  random: () => number;
  retries: number;
}): number | undefined => {
  if (abortSignal?.aborted === true) {
    return undefined;
  }
  const delay = providerRetryDelay({ error, retries, random: random() });
  if (
    delay === undefined ||
    (deadlineAt !== undefined && performance.now() + delay >= deadlineAt)
  ) {
    return undefined;
  }
  return delay;
};

/**
 * Waits `delay` ms. A cancellation during the wait ends the run as one
 * during the call would.
 */
const waitBeforeRetry = async (
  delay: number,
  abortSignal: AbortSignal | undefined,
): Promise<void> => {
  const waited = await Result.tryPromise({
    try: async () =>
      await sleep(
        delay,
        abortSignal === undefined ? {} : { signal: abortSignal },
      ),
    catch: (error: unknown) => error,
  });
  if (Result.isError(waited)) {
    // A deadline settles in `withGenerationDeadline` either way.
    if (isAbortRejection({ error: waited.error, signal: abortSignal })) {
      throw cancelledGenerationError(abortSignal);
    }
    throw waited.error;
  }
};

export type ProviderRetryOptions = {
  /** When the call's deadline falls, on the `performance.now()` clock. */
  deadlineAt?: number | undefined;
  /** The backoff jitter's source; `Math.random` unless a test pins it. */
  random?: (() => number) | undefined;
};

/**
 * Sends a model request again while it fails the way the provider SDKs
 * retried (`provider-retry-policy.ts`): the one retry loop a request has, so
 * every send passes through `run` and every check `run` makes. Provider
 * clients are built with their own retries off. A failure that is not
 * transient, the last attempt's failure and a stated delay longer than a
 * caller holds a request for reach the caller unchanged, the delay still on
 * the error so the caller can say when to retry. The wait honours the abort
 * signal and the call's deadline.
 *
 * It runs inside `request`'s scope, which its caller opened before the
 * request's model resolved; the wait honours that request's signal. `run`
 * opens each send on `request` (`sendThrough`) as it dispatches
 * it, so a send's telemetry learns whether its failure was retried or ended
 * the request.
 */
export const withProviderRetryWait = async <T>(
  request: ProviderRequest,
  run: (request: ProviderRequest) => Promise<T>,
  { deadlineAt, random = Math.random }: ProviderRetryOptions = {},
): Promise<T> => {
  const { abortSignal } = request.identity;
  for (let retries = 0; ; retries += 1) {
    const attempt = await Result.tryPromise({
      try: async () => await run(request),
      catch: (error: unknown) => error,
    });
    if (Result.isOk(attempt)) {
      return attempt.value;
    }
    const delay = retryDelayWithin({
      abortSignal,
      deadlineAt,
      error: attempt.error,
      random,
      retries,
    });
    if (delay === undefined) {
      throw attempt.error;
    }
    request.awaitResend();
    await waitBeforeRetry(delay, abortSignal);
  }
};

type ProviderStreamRetryOptions<T> = ProviderRetryOptions & {
  /** Opens the stream; called once per attempt, and opens its send on
   *  `request` (`sendThrough`) as it dispatches it. */
  open: (request: ProviderRequest) => AsyncIterable<T>;
  /**
   * Items a stream opens with before it carries any output (a run's
   * `RUN_STARTED`): held back until the first output arrives, and dropped
   * with a failed attempt, so the caller sees one run.
   */
  isPreamble?: ((item: T) => boolean) | undefined;
  /** The failure an item reports in-band (a `RUN_ERROR`), if it is one. */
  failureOf?: ((item: T) => unknown) | undefined;
  /**
   * Whether the attempt acted before its first output (a resumed run's
   * pending tool ran): such an attempt is not sent again, whatever failed.
   */
  actedBeforeOutput?: (() => boolean) | undefined;
};

/**
 * {@link withProviderRetryWait} for a streamed request: a stream that fails
 * before its first output is opened again under the same policy, as the
 * provider SDKs retried a request until its response began. Once output has
 * reached the caller nothing is sent again; a failure after it, and the last
 * attempt's failure, reach the caller as they arrived (thrown, or in-band).
 *
 * @yields The items of the attempt that answered, or of the last attempt.
 */
export const withProviderStreamRetryWait = async function* <T>(
  request: ProviderRequest,
  {
    open,
    isPreamble = () => false,
    failureOf = () => undefined,
    actedBeforeOutput,
    deadlineAt,
    random = Math.random,
  }: ProviderStreamRetryOptions<T>,
): AsyncIterable<T> {
  const { abortSignal } = request.identity;
  for (let retries = 0; ; retries += 1) {
    const held: T[] = [];
    let started = false;
    let retryAfterMs: number | undefined;
    const retryDelayOf = (error: unknown) =>
      actedBeforeOutput?.() === true
        ? undefined
        : retryDelayWithin({ abortSignal, deadlineAt, error, random, retries });
    try {
      for await (const item of open(request)) {
        const reported = failureOf(item);
        if (reported !== undefined) {
          // An error the reader derives from this item reports this request.
          bindFailureToRequest(item, request.identity);
        }
        if (started) {
          yield item;
          continue;
        }
        if (isPreamble(item)) {
          held.push(item);
          continue;
        }
        if (reported !== undefined) {
          retryAfterMs = retryDelayOf(reported);
          if (retryAfterMs !== undefined) {
            break;
          }
        }
        // Output, or a failure that is not retried: either way the caller
        // reads this run from here on, as it arrives.
        started = true;
        yield* held.splice(0);
        yield item;
      }
    } catch (error) {
      if (started) {
        throw error;
      }
      retryAfterMs = retryDelayOf(error);
      if (retryAfterMs === undefined) {
        // The attempt the caller reads ends as it arrived: its preamble,
        // then the failure.
        yield* held;
        throw error;
      }
    }
    if (retryAfterMs === undefined) {
      yield* held;
      return;
    }
    request.awaitResend();
    await waitBeforeRetry(retryAfterMs, abortSignal);
  }
};

export const generateTanStackTextForTask = async (
  options: GenerateTanStackTextForTaskOptions,
): Promise<string> => {
  const threadId = Bun.randomUUIDv7();
  return await withGenerationDeadline(
    options,
    async (abortSignal, deadlineAt, generation) =>
      await generateTanStackTextWithin(
        {
          ...options,
          abortSignal,
          generation: generation ?? options.generation,
        },
        threadId,
        deadlineAt,
      ),
  );
};

const generateTanStackTextWithin = async (
  options: GenerateTanStackTextForTaskOptions,
  threadId: string,
  deadlineAt: number | undefined,
): Promise<string> => {
  // Checked before the model resolves: a dispatch on a settled proof panics.
  const abortSignal = admittedDispatchSignal(options);
  const abortController = abortSignal
    ? abortControllerFromSignal(abortSignal)
    : undefined;
  // The request's scope opens before its model resolves: it records the
  // request's end however it ends.
  const scope = providerRequestScope({
    abortSignal: abortController?.signal,
    analytics: options.analytics,
    generation: options.generation,
  });
  const generate = async (request: ProviderRequest): Promise<string> => {
    const model = await resolveDispatchModel(options, abortSignal);
    let output = "";
    for await (const delta of streamTanStackTextDeltas({
      request,
      threadId,
      abortController,
      analytics: options.analytics,
      beforeEachDispatch: options.beforeEachDispatch,
      caching: options.caching,
      maxOutputTokens: options.maxOutputTokens,
      messages: guardedMessagesFromInput(options),
      model,
      serviceTier: options.serviceTier,
      system: guardedSystemPrompt(options),
      temperature: options.temperature,
      deadlineAt,
      acceptFinish: (finish) => {
        // A cancelled run leaves the chat loop through a plain `break` on
        // the next chunk: no `RUN_FINISHED`, nothing thrown. Whether a
        // cancellation instead surfaces as an adapter rejection races the
        // provider stream, so without this the same cancellation is
        // sometimes a cancellation and sometimes an unfinished run, and a
        // failure sink grades the two differently. A reported finish
        // separates them: that run completed before the signal fired.
        if (finish.kind === "unfinished" && abortSignal?.aborted === true) {
          throw cancelledGenerationError(abortSignal);
        }
        if (!finishAccepted(options.finishPolicy, finish)) {
          throw refusedFinishError(model, finish);
        }
      },
    })) {
      output += delta;
    }
    return output;
  };

  try {
    return await withProviderRequest(scope, generate);
  } catch (error) {
    if (isAbortRejection({ error, signal: abortSignal })) {
      throw derivedFailure(cancelledGenerationError(abortSignal), error);
    }

    throw error;
  }
};

export const streamTanStackTextForTask = async function* (
  options: TanStackTextForTaskOptions & StreamingDispatchOptions,
): AsyncIterable<string> {
  // Checked before the model resolves: a dispatch on a settled proof panics.
  const abortSignal = admittedDispatchSignal(options);
  const abortController = abortSignal
    ? abortControllerFromSignal(abortSignal)
    : undefined;
  const deltas = async function* (request: ProviderRequest) {
    const model = await resolveDispatchModel(options, abortSignal);
    yield* streamTanStackTextDeltas({
      request,
      threadId: Bun.randomUUIDv7(),
      abortController,
      analytics: options.analytics,
      caching: options.caching,
      maxOutputTokens: options.maxOutputTokens,
      messages: guardedMessagesFromInput(options),
      model,
      serviceTier: options.serviceTier,
      system: guardedSystemPrompt(options),
      temperature: options.temperature,
    });
  };
  // The request's scope opens before its model resolves: it records the
  // request's end however it ends.
  yield* streamProviderRequest(
    providerRequestScope({
      abortSignal: abortController?.signal,
      analytics: options.analytics,
      generation: options.generation,
    }),
    deltas,
  );
};

type SentRun = {
  /** The send, for the run's telemetry. */
  attempt: ProviderAttempt;
  /** The adapter the run must call the provider through. */
  adapter: AnyTextAdapter;
};

/**
 * One run's send of `request` through `adapter`. The send opens as the run
 * first calls the provider, so a run that ends before that call (cut by its
 * signal, or failed before it reached the model) sent nothing, and its
 * request ends as one that did not send. Every other member is the
 * adapter's own, its methods bound to it.
 */
export const sendThrough = (
  request: ProviderRequest,
  adapter: AnyTextAdapter,
): SentRun => {
  const { attempt, dispatch } = request.send();
  const chatStream: AnyTextAdapter["chatStream"] = (options) => {
    dispatch();
    return adapter.chatStream(options);
  };
  const structuredOutput: AnyTextAdapter["structuredOutput"] = async (
    options,
  ) => {
    dispatch();
    return await adapter.structuredOutput(options);
  };
  const rawStructuredStream = adapter.structuredOutputStream;
  const structuredOutputStream: AnyTextAdapter["structuredOutputStream"] =
    rawStructuredStream === undefined
      ? undefined
      : (options) => {
          dispatch();
          return rawStructuredStream.call(adapter, options);
        };
  const sending = new Proxy(adapter, {
    get: (wrapped, key) => {
      if (key === "chatStream") {
        return chatStream;
      }
      if (key === "structuredOutput") {
        return structuredOutput;
      }
      if (key === "structuredOutputStream") {
        return structuredOutputStream;
      }
      const value: unknown = Reflect.get(wrapped, key, wrapped);
      if (typeof value !== "function") {
        return value;
      }
      const bound: unknown = value.bind(wrapped);
      return bound;
    },
  });
  return { attempt, adapter: sending };
};

/**
 * Text only: a truncated structured response is unusable however the caller
 * grades completeness, so structured-output methods remain untouched.
 */
const normalizeOutputCeilingTextStops = (
  adapter: AnyTextAdapter,
): AnyTextAdapter => ({
  ...adapter,
  chatStream: (options) =>
    readOutputCeilingStopAsLength(adapter.chatStream(options)),
});

/**
 * The adapter a text run must be dispatched through for its finish to be
 * readable: an output-ceiling stop arrives as a `RUN_ERROR` rather than a
 * `RUN_FINISHED` on more than one adapter, so a caller reading the run's
 * finish off the raw adapter would grade a truncated answer as a failure on
 * one provider and as a whole answer on the next. Every caller that grades a
 * finish goes through here.
 *
 * The rule is `readOutputCeilingStopAsLength`'s, which the model factory
 * already applies to every provider adapter; reading a stream through it
 * twice changes nothing, and this keeps an adapter the factory did not build
 * (the local mock model) graded the same way. A ceiling stop read as
 * `length` still fails `require-complete`, so a caller that demands a whole
 * answer rejects it either way.
 */
export const textAdapterWithNormalizedStops = (
  model: ResolvedTanStackTextModel,
): AnyTextAdapter => normalizeOutputCeilingTextStops(model.adapter);

/** Text collected from one chat run, plus the finish the run reported. */
export type TanStackTextRun = {
  finish: TextRunFinish;
  text: string;
};

/**
 * Run a text chat to completion and keep both halves of the answer: the
 * collected text and how the run ended. Collecting only the text drops the finish,
 * which leaves a caller unable to tell a whole answer from one cut at the
 * output ceiling — for a drafted document field that difference is the
 * difference between a value and a sentence ending mid-word.
 *
 * Unlike `generateTanStackTextForTask` this takes the assembled chat options,
 * so a run carrying tools (the skill loop) can be graded the same way. The
 * caller owns the model resolution and must dispatch through
 * {@link textAdapterWithNormalizedStops}.
 */
/**
 * The proof a direct chat run was admitted under. The run's abort follows the
 * admitted action, so model work never outlives the lease that admitted it.
 */
type AdmittedChatRunOptions = StreamChatChunksOptions & {
  model: ResolvedTanStackTextModel;
  admission: ModelDispatchScope["admission"];
  userId: ModelDispatchScope["userId"];
  /** Bound to each send ahead of `middleware`, so its failures are counted
   *  per request (`TanStackAIAnalyticsCallbacks.middlewareFor`). */
  analytics?: ChatRunAnalytics | undefined;
};

const admittedChatRunOptions = ({
  admission,
  userId,
  abortController,
  analytics: _analytics,
  ...options
}: AdmittedChatRunOptions): StreamChatChunksOptions & {
  model: ResolvedTanStackTextModel;
} => {
  const controller = admittedAbortController({
    admission,
    userId,
    abortController,
  });
  return controller === undefined
    ? options
    : { ...options, abortController: controller };
};

type AdmittedRunControl = Pick<
  AdmittedChatRunOptions,
  "admission" | "userId" | "abortController"
>;

// The signal an admitted run dispatches under: its caller's, joined with an
// organization admission's, after checking the proof still admits work.
const admittedRunSignal = ({
  admission,
  userId,
  abortController,
}: AdmittedRunControl): AbortSignal | undefined => {
  switch (admission.type) {
    case "organization":
      return admittedDispatchSignal({
        organizationId: admission.organizationId,
        userId,
        admission,
        abortSignal: abortController?.signal,
      });
    case "no-organization":
      assertModelDispatchScope({ organizationId: null, userId, admission });
      return abortController?.signal;
    default:
      admission satisfies never;
      return panic("Unhandled model dispatch admission");
  }
};

const admittedAbortController = (
  control: AdmittedRunControl,
): AbortController | undefined => {
  const signal = admittedRunSignal(control);
  // A signal joined with the admission's needs a controller of its own.
  return signal === undefined || signal === control.abortController?.signal
    ? control.abortController
    : abortControllerFromSignal(signal);
};

type ChatRunMiddleware = NonNullable<
  StreamChatChunksOptions["middleware"]
>[number];

/**
 * A chat run's chunks, opened again while the run fails before its first
 * output (`withProviderStreamRetryWait`): a `RUN_STARTED` is all it may have
 * shown, and its `RUN_ERROR` decides the retry. A tool runs only after the
 * model's call to it, which is output, except a resumed run's pending tool,
 * which the engine runs before its first request: `retryGuard`, a middleware
 * the run must carry, records that, and such an attempt is not sent again.
 *
 * @yields The chunks of the attempt that answered, or of the last attempt.
 */
export const withProviderChatRunRetry = <TChunk extends PublicStreamChunk>({
  scope,
  model,
  open,
}: {
  /** The run's request scope: its model is resolved, so it opens here. */
  scope: ProviderRequestScope;
  model: ResolvedTanStackTextModel;
  /** Opens the run with `retryGuard` among its middleware, and its send on
   *  `request` (`sendThrough`); called once per attempt. */
  open: (
    retryGuard: ChatRunMiddleware,
    request: ProviderRequest,
  ) => AsyncIterable<TChunk>;
}): AsyncIterable<TChunk> => {
  let acted = false;
  const retryGuard: ChatRunMiddleware = {
    name: "stella-provider-retry-guard",
    onBeforeToolCall: () => {
      acted = true;
    },
  };
  return streamProviderRequest(scope, (request) =>
    withProviderStreamRetryWait(request, {
      open: (attemptRequest) => {
        acted = false;
        return open(retryGuard, attemptRequest);
      },
      isPreamble: (chunk) => chunk.type === EventType.RUN_STARTED,
      failureOf: (chunk) =>
        chunk.type === EventType.RUN_ERROR
          ? tanStackRunError(chunk, model)
          : undefined,
      actedBeforeOutput: () => acted,
    }),
  );
};

/** Each attempt of a chat run checks its admission again; the wait between
 *  attempts ends with the admission as the attempts do. */
const retriedChatRunChunks = (
  admitted: AdmittedChatRunOptions,
): AsyncIterable<PublicStreamChunk> =>
  withProviderChatRunRetry({
    scope: providerRequestScope({
      abortSignal: admittedRunSignal(admitted),
      analytics: admitted.analytics,
      generation: undefined,
    }),
    model: admitted.model,
    open: (retryGuard, request) => {
      const options = admittedChatRunOptions(admitted);
      const run = sendThrough(request, options.adapter);
      const sent =
        admitted.analytics === undefined
          ? []
          : [admitted.analytics.middlewareFor(run.attempt)];
      return streamChatChunks({
        ...options,
        adapter: run.adapter,
        middleware:
          options.middleware === undefined
            ? [...sent, retryGuard]
            : [...sent, ...options.middleware, retryGuard],
      });
    },
  });

export const collectTanStackTextRun = async (
  admitted: AdmittedChatRunOptions,
): Promise<TanStackTextRun> => {
  const options = admittedChatRunOptions(admitted);
  // Assigned from the loop below; a property keeps the declared union instead
  // of narrowing to the initial branch.
  const run: { finish: TextRunFinish } = { finish: { kind: "unfinished" } };
  let text = "";

  const result = await Result.tryPromise(async () => {
    for await (const chunk of retriedChatRunChunks(admitted)) {
      throwIfTanStackRunError(chunk, options.model);
      if (chunk.type === EventType.RUN_FINISHED) {
        // A tool loop runs several times inside one call; the last finish is
        // the one that produced the answer being returned.
        run.finish =
          runFinishedOutcomeOf(chunk) === "cancelled"
            ? { kind: "unfinished" }
            : finishedRunOf(chunk);
        continue;
      }
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        text += chunk.delta;
      }
    }

    return { finish: run.finish, text };
  });
  if (Result.isError(result)) {
    throw withRecoveredProviderStatus({
      error: result.error.cause,
      model: options.model,
      abortSignal: options.abortController?.signal,
    });
  }
  return result.value;
};

/** What a caller's check is told of the request about to leave. */
export type DispatchedRequest = {
  /** The most output the request lets the provider bill, reasoning included;
   *  absent where the request leaves it to the provider. */
  outputCeiling: number | undefined;
};

/** A caller's check before one provider request; an error refuses it. */
export type DispatchCheck = (
  request: DispatchedRequest,
) => Promise<Result<void, unknown>>;

/** Streaming runs do not take a dispatch check: a caller that needs one
 * uses the awaited generation, which runs it before every request. */
type StreamingDispatchOptions = { beforeEachDispatch?: never };

/** Runs the caller's check and stops the run when it refuses. */
export const checkBeforeDispatch = async (
  check: DispatchCheck | undefined,
  request: DispatchedRequest,
) => {
  if (check === undefined) {
    return;
  }
  const verdict = await check(request);
  if (Result.isError(verdict)) {
    throw new DispatchRefusedError({
      message: "The caller refused a model request before it was sent",
      refusal: verdict.error,
    });
  }
};

// A request stream that first runs the caller's per-request check.
const afterDispatchCheck = async function* <TChunk>(
  beforeEachDispatch: DispatchCheck | undefined,
  dispatched: DispatchedRequest,
  stream: () => AsyncIterable<TChunk>,
): AsyncIterable<TChunk> {
  await checkBeforeDispatch(beforeEachDispatch, dispatched);
  yield* stream();
};

const streamTanStackTextDeltas = async function* ({
  request: scopeRequest,
  threadId,
  abortController,
  analytics,
  beforeEachDispatch,
  caching,
  maxOutputTokens,
  messages,
  model,
  serviceTier,
  system,
  temperature,
  deadlineAt,
  acceptFinish,
}: {
  /** The request, its scope opened before its model resolved. */
  request: ProviderRequest;
  threadId: string;
  abortController: AbortController | undefined;
  analytics: TanStackAIAnalyticsCallbacks | undefined;
  beforeEachDispatch?: DispatchCheck | undefined;
  caching: CachingDecision;
  maxOutputTokens: number | undefined;
  messages: GuardedModelMessages<ModelMessage[]>;
  model: ResolvedTanStackTextModel;
  serviceTier: AIRequestServiceTier;
  system: GuardedSystemPrompt | undefined;
  temperature: number | undefined;
  /** When the call's deadline falls, on the `performance.now()` clock. */
  deadlineAt?: number | undefined;
  /**
   * Grades the finish a run ended with, inside its request: a finish it
   * refuses by throwing fails the request, as a provider failure would.
   */
  acceptFinish?: ((finish: TextRunFinish) => void) | undefined;
}): AsyncIterable<string> {
  const modelAnalytics = analytics?.forModel(model);
  // The finish of the run being read; each send starts unfinished.
  let finish: TextRunFinish = { kind: "unfinished" };
  yield* iterateWithStandardServiceTierFallback({
    request: scopeRequest,
    deadlineAt,
    model,
    serviceTier,
    afterRun:
      acceptFinish === undefined
        ? undefined
        : () => {
            acceptFinish(finish);
          },
    stream: (requestedServiceTier, request) => {
      finish = { kind: "unfinished" };
      const modelOptions = mergeGenerationOptions({
        caching,
        model,
        maxOutputTokens,
        serviceTier: requestedServiceTier,
        temperature,
      });
      const dispatched = {
        outputCeiling: sentOutputCeiling(model, modelOptions),
      };
      return afterDispatchCheck(beforeEachDispatch, dispatched, () => {
        const run = sendThrough(request, textAdapterWithNormalizedStops(model));
        return streamChatChunks({
          threadId,
          adapter: run.adapter,
          messages,
          ...systemPromptsPatch({ caching, model, system }),
          modelOptions,
          ...(modelAnalytics
            ? { middleware: [modelAnalytics.middlewareFor(run.attempt)] }
            : {}),
          ...(abortController ? { abortController } : {}),
        });
      });
    },
    onChunk: (chunk) => {
      if (chunk.type === EventType.RUN_FINISHED) {
        finish = finishedRunOf(chunk);
        return undefined;
      }
      if (
        chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
        chunk.delta.length > 0
      ) {
        return chunk.delta;
      }
      return undefined;
    },
  });
};

type StandardServiceTierFallbackOptions<TResult> = {
  /** The request, its scope opened by the caller before its model resolved. */
  request: ProviderRequest;
  /** When the call's deadline falls, on the `performance.now()` clock. */
  deadlineAt?: number | undefined;
  /** Sent without retries: a run whose tools may act between its requests. */
  sendOnce?: boolean | undefined;
  model: ResolvedTanStackTextModel;
  serviceTier: AIRequestServiceTier;
  /** Sends the request once on `serviceTier`, opening its send on `request`
   *  as it dispatches it. */
  run: (
    serviceTier: AIRequestServiceTier,
    request: ProviderRequest,
  ) => Promise<TResult>;
};

// Where a non-streaming model request is sent, once per attempt: its retries
// (`withProviderRetryWait`) and its service-tier fallback are decided here.
// A deferred tier is asked once; a failure the standard tier need not share
// moves the request there at once, and later attempts repeat the standard
// request. Every failure leaves through `withRecoveredProviderStatus`, so
// both decisions read the provider's status even where only the message
// still carries it.
const withStandardServiceTierFallback = async <TResult>({
  request,
  deadlineAt,
  sendOnce = false,
  model,
  serviceTier,
  run,
}: StandardServiceTierFallbackOptions<TResult>): Promise<TResult> => {
  let tier = serviceTier;
  const { abortSignal } = request.identity;
  const send = async (): Promise<TResult> => {
    try {
      return await run(tier, request);
    } catch (error) {
      throw withRecoveredProviderStatus({ error, model, abortSignal });
    }
  };
  const attempt = async (): Promise<TResult> => {
    const sent = await Result.tryPromise({
      try: async () => await send(),
      catch: (error: unknown) => error,
    });
    if (Result.isOk(sent)) {
      return sent.value;
    }
    if (
      !shouldRetryWithStandardServiceTier({
        error: sent.error,
        model,
        serviceTier: tier,
      })
    ) {
      throw sent.error;
    }
    tier = "standard";
    return await send();
  };
  return sendOnce
    ? await attempt()
    : await withProviderRetryWait(request, attempt, { deadlineAt });
};

/** Whether a run offers the model tools, which may act between requests. */
const offersTools = (tools: readonly unknown[] | undefined): boolean =>
  tools !== undefined && tools.length > 0;

type StandardServiceTierStreamFallbackOptions<
  TChunk extends PublicStreamChunk,
  TResult,
> = {
  /** The request, its scope opened by the caller before its model resolved. */
  request: ProviderRequest;
  /** When the call's deadline falls, on the `performance.now()` clock. */
  deadlineAt?: number | undefined;
  model: ResolvedTanStackTextModel;
  serviceTier: AIRequestServiceTier;
  /** Opens the stream on `serviceTier`, opening its send on `request` as it
   *  dispatches it. */
  stream: (
    serviceTier: AIRequestServiceTier,
    request: ProviderRequest,
  ) => AsyncIterable<TChunk>;
  onChunk: (chunk: TChunk) => TResult | undefined;
  /**
   * Runs once a run has ended without failing, still inside its request, so
   * a failure it throws is the request's, decided like a send's failure.
   */
  afterRun?: (() => void) | undefined;
};

// `withStandardServiceTierFallback` for a streamed request: an attempt that
// fails before its first result is sent again (`withProviderStreamRetryWait`),
// on the standard tier once a deferred tier has failed.
const iterateWithStandardServiceTierFallback = <
  TChunk extends PublicStreamChunk,
  TResult,
>({
  request,
  deadlineAt,
  model,
  serviceTier,
  stream,
  onChunk,
  afterRun,
}: StandardServiceTierStreamFallbackOptions<
  TChunk,
  TResult
>): AsyncIterable<TResult> => {
  let tier = serviceTier;
  const { abortSignal } = request.identity;
  const attempt = async function* (
    attemptRequest: ProviderRequest,
  ): AsyncIterable<TResult> {
    let yielded = false;
    try {
      for await (const chunk of stream(tier, attemptRequest)) {
        throwIfTanStackRunError(chunk, model);
        const result = onChunk(chunk);
        if (result === undefined) {
          continue;
        }
        yielded = true;
        yield result;
      }
      return;
    } catch (error) {
      const recovered = withRecoveredProviderStatus({
        error,
        model,
        abortSignal,
      });
      if (
        yielded ||
        !shouldRetryWithStandardServiceTier({
          error: recovered,
          model,
          serviceTier: tier,
        })
      ) {
        throw recovered;
      }
    }
    tier = "standard";
    yield* attempt(attemptRequest);
  };
  return withProviderStreamRetryWait(request, {
    deadlineAt,
    async *open(attemptRequest) {
      yield* attempt(attemptRequest);
      afterRun?.();
    },
  });
};

const throwIfTanStackRunError = (
  chunk: PublicStreamChunk,
  model: ResolvedTanStackTextModel,
): void => {
  if (chunk.type !== EventType.RUN_ERROR) {
    return;
  }
  throw tanStackRunError(chunk, model);
};

const tanStackRunError = (
  chunk: RunErrorEvent,
  model: ResolvedTanStackTextModel,
): ProviderCallError => {
  const error = createProviderCallError({
    model,
    status: chunk.code === MANAGED_PROVIDER_UNAVAILABLE_CODE ? 503 : 502,
    code: chunk.code,
    evidence: chunk.rawEvent ?? providerErrorBody(chunk.message),
  });
  return derivedFailure(
    chunk.code === MANAGED_PROVIDER_UNAVAILABLE_CODE
      ? classifyFailure(error, "model_unavailable")
      : error,
    chunk,
  );
};

type RecoveredProviderStatusOptions = {
  error: unknown;
  model: ResolvedTanStackTextModel;
  abortSignal?: AbortSignal | undefined;
};

const PROVIDER_OWNED_ERROR_KIND = {
  quota_exhausted: true,
  provider_billing: true,
  provider_credentials_rejected: true,
  model_unavailable: true,
  provider_unavailable: true,
  provider_stream_incomplete: true,
  // The provider's block reason is the run error's code.
  prompt_blocked: true,
  // Named by this service from the run's own outcome, not by the provider.
  output_incomplete: false,
  output_invalid: false,
  output_moderated: false,
  deadline_exceeded: false,
  loop_detected: false,
  empty_completion: false,
  // Named by the computer a local turn runs on.
  local_runner_needs_login: false,
  local_runner_limit_reached: false,
  local_runner_unavailable: false,
  local_runner_lost: false,
  local_runner_failed: false,
  local_runner_turn_too_large: false,
  // Named by a chat turn's delivery log.
  turn_too_large: false,
  local_runner_not_reached: false,
  local_runner_relinked: false,
  local_runner_restoring: false,
  local_runner_folder_unavailable: false,
  local_runner_no_computer: false,
  local_runner_harness_unavailable: false,
  local_runner_model_unavailable: false,
  local_runner_reasoning_effort_unavailable: false,
  local_runner_approvals_unavailable: false,
  local_runner_folder_not_approved: false,
  local_runner_tools_unavailable: false,
  local_runner_actions_unchecked: false,
  local_runner_network_policy_unavailable: false,
  unknown: false,
} as const satisfies Record<AIErrorKind, boolean>;

// Being tagged is not ownership: better-result's `Panic` and
// `UnhandledException`, and any library's tagged class, carry foreign text.
const OWNED_RUN_FAILURES = [
  HandlerError,
  ChatLoopDetectedError,
  ChatEmptyCompletionError,
] as const;

const isOwnedRunFailure = (error: Error): boolean =>
  OWNED_RUN_FAILURES.some((ErrorClass) => error instanceof ErrorClass);

const recoveredProviderStatus = ({
  error,
  model,
  abortSignal,
}: RecoveredProviderStatusOptions): unknown => {
  if (
    error instanceof ProviderCallError ||
    error instanceof DispatchRefusedError ||
    isAbortRejection({ error, signal: abortSignal })
  ) {
    return error;
  }
  if (!(error instanceof Error)) {
    return new ModelRunError({ model });
  }
  if (hasManagedProviderUnavailableCode(error)) {
    return classifyFailure(
      createProviderCallError({
        model,
        status: 503,
        code: MANAGED_PROVIDER_UNAVAILABLE_CODE,
        evidence: error,
      }),
      "model_unavailable",
    );
  }
  const body = providerErrorBody(error.message);
  const evidence =
    body === undefined
      ? error
      : { cause: body, requestId: providerRequestIdFrom(error) };
  const kind = providerFailureKind(evidence);
  // An answer that arrived but cannot be used is named from the code the
  // engine or adapter reported, whatever else the chain carries: left to the
  // fallback below it would leave as a bare `ModelRunError` and grade as an
  // unclassified defect.
  if (!isOwnedRunFailure(error) && kind === "output_incomplete") {
    return new ModelOutputIncompleteError({ model });
  }
  if (!isOwnedRunFailure(error) && kind === "output_invalid") {
    return new ModelOutputInvalidError({ model });
  }
  // A refusal the model answered with is the same filtered outcome as a
  // `content_filter` finish.
  if (!isOwnedRunFailure(error) && kind === "output_moderated") {
    return new ModelOutputModeratedError({ model });
  }
  if (
    !hasProviderFailureInCauseChain(evidence) &&
    !PROVIDER_OWNED_ERROR_KIND[kind]
  ) {
    return isOwnedRunFailure(error) ? error : new ModelRunError({ model });
  }
  return createProviderCallError({
    model,
    status: kind === "unknown" ? 500 : 502,
    evidence,
  });
};

/**
 * The one exit of a failed model run. Every result carries a message Stella
 * owns: a provider failure becomes a `ProviderCallError`, an application
 * `TaggedError` (a curated refusal, a loop or empty-completion verdict) and
 * the caller's own abort keep their identity, and anything else (a structured
 * output the engine could not parse or validate, a library error thrown
 * mid-run) becomes a `ModelRunError`, whose fixed message holds no model text.
 */
export const withRecoveredProviderStatus = (
  options: RecoveredProviderStatusOptions,
): unknown => derivedFailure(recoveredProviderStatus(options), options.error);

const shouldRetryWithStandardServiceTier = ({
  error,
  model,
  serviceTier,
}: {
  error: unknown;
  model: ResolvedTanStackTextModel;
  serviceTier: AIRequestServiceTier;
}): boolean =>
  model.provider === "openai" &&
  !hasManagedProviderUnavailableCode(error) &&
  isDeferredServiceTier(serviceTier) &&
  isRetryableServiceTierFallbackError(error);

// `chat({ outputSchema })` does not rethrow the adapter's error: it records
// the failure and throws `new Error(message, { cause: providerError })`, so
// the status and retry hints live one `cause` down. The streaming paths throw
// the provider error itself, and a body-only failure arrives inside the
// `HandlerError` `withRecoveredProviderStatus` built for it, whose own 502 is
// this service's, not the provider's. Walk the chain to the first link that
// carries a provider status, using the classifier's own reader so the status
// the retry is decided on is the status the failure is named by; the depth
// bound keeps a cyclic cause from hanging the request.
const MAX_CAUSE_DEPTH = 8;

const hasManagedProviderUnavailableCode = (error: unknown): boolean => {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (!isRecord(current)) {
      return false;
    }
    if (current["code"] === MANAGED_PROVIDER_UNAVAILABLE_CODE) {
      return true;
    }
    current = current["cause"];
  }
  return false;
};

const hasProviderFailureInCauseChain = (error: unknown): boolean => {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (!isRecord(current)) {
      return false;
    }
    if (
      current instanceof ProviderCallError ||
      providerStatusCode(current) !== null
    ) {
      return true;
    }
    current = current["cause"];
  }
  return false;
};

const providerErrorInCauseChain = (
  error: unknown,
): { record: Record<string, unknown>; statusCode: number } | null => {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (!isRecord(current)) {
      return null;
    }
    const statusCode = providerStatusCode(current);
    if (statusCode !== null) {
      return { record: current, statusCode };
    }
    current = current["cause"];
  }
  return null;
};

/**
 * A run error the provider's own answer does not account for.
 *
 * The streaming seam's `RUN_ERROR` carries the provider's message and nothing
 * else: the engine drops the status the adapter's exception held, so a flex or
 * batch tier that was merely unavailable reaches this predicate with nothing
 * to judge. That run still failed at the provider, which is the case the
 * deferred-tier fallback exists for, so it retries once on the standard tier.
 *
 * The classifier decides "unaccounted for", not the absence of a number: an
 * adapter can name a permanent answer through a provider-owned marker that
 * carries no status at all (a rejected key), and a named answer is the
 * provider's verdict however it was spelled.
 */
const isUnattributedRunError = (error: unknown): boolean =>
  error instanceof ProviderCallError &&
  error.status === 502 &&
  classifyAIError(error) === "unknown";

const isRetryableServiceTierFallbackError = (error: unknown): boolean => {
  const provider = providerErrorInCauseChain(error);
  if (provider === null) {
    return isUnattributedRunError(error);
  }

  const isRetryable = provider.record["isRetryable"];
  if (isRetryable === false) {
    return false;
  }
  if (isRetryable === true) {
    return true;
  }

  return provider.statusCode === 429 || provider.statusCode >= 500;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const structuredOutputProjectionOptions = ({
  mock,
  provider,
}: {
  mock: boolean;
  provider: string;
}): ProviderSafeJsonSchemaProjectionOptions =>
  providerSafeJsonSchemaOptionsForTanStackProvider(
    provider,
    mock ? "mock-structured-output" : "structured-output",
  );

type StructuredOutputWireJsonSchemaOptions = {
  /** Whether the local mock answers the request instead of `provider`. */
  mock: boolean;
  outputSchema: v.GenericSchema;
  provider: OrganizationAIProvider;
};

/**
 * The JSON Schema a structured-output request actually sends. `@tanstack/ai`
 * runs this exact conversion on the schema handed to `chat`, so sizing a
 * request against anything else would drift from what the provider compiles.
 */
export const structuredOutputWireJsonSchema = ({
  mock,
  outputSchema,
  provider,
}: StructuredOutputWireJsonSchemaOptions): unknown =>
  convertSchemaToJsonSchema(
    toTanStackValibotSchema(
      outputSchema,
      structuredOutputProjectionOptions({ mock, provider }),
    ),
    { forStructuredOutput: true },
  );

/**
 * The one seam every structured-output request in this API passes through, so
 * a schema over the provider's grammar budget cannot reach a provider and come
 * back as an unrecoverable HTTP 400. Callers that can shrink their request
 * (the workflow batch splitter) size it before dispatch; this is the backstop
 * for the ones that cannot.
 */
const guardStructuredOutputBudget = ({
  model,
  outputSchema,
}: {
  model: ResolvedTanStackTextModel;
  outputSchema: v.GenericSchema;
}): void => {
  // The mock adapter answers locally: no provider compiles the grammar, and
  // its projection deliberately keeps keywords the wire schema drops.
  if (isMockTextAdapter(model.adapter)) {
    return;
  }

  const budget = checkStructuredOutputBudget({
    ...modelRuntimeTarget(model),
    schema: structuredOutputWireJsonSchema({
      mock: false,
      outputSchema,
      provider: model.provider,
    }),
  });
  if (Result.isError(budget)) {
    throw budget.error;
  }
};

/**
 * The repair turn a structured answer gets when it does not match its schema.
 *
 * The model is shown its own answer and told exactly where it breaks the
 * schema: the path of each failing value and what the schema expected there.
 * It answers once more, and that answer passes the full schema or the run
 * fails as `output_invalid`. One round only: a repair never repairs a repair,
 * and nothing here fills in, converts or drops a value on the model's behalf.
 *
 * The issue list carries paths and expectations only, never the received
 * value: the outcome line is logged, and a received value is model output
 * that can quote the document.
 */

/** More issues than this add length, not information, to the repair turn. */
const MAX_REPAIR_ISSUES = 20;

type StructuredOutputIssue = {
  /** Dotted path to the failing value; `(root)` for the answer itself. */
  readonly path: string;
  /** What the schema expected there, as Valibot names it. */
  readonly expected: string;
  /** The Valibot issue type (`string`, `strict_object`, `min_length`, ...). */
  readonly type: string;
};

const issuePath = (issue: v.BaseIssue<unknown>): string =>
  issue.path === undefined || issue.path.length === 0
    ? "(root)"
    : issue.path.map(({ key }) => String(key)).join(".");

const structuredOutputIssues = (
  issues: readonly v.BaseIssue<unknown>[],
): StructuredOutputIssue[] =>
  issues.slice(0, MAX_REPAIR_ISSUES).map((issue) => ({
    path: issuePath(issue),
    expected: issue.expected ?? issue.type,
    type: issue.type,
  }));

const repairInstruction = (issues: readonly StructuredOutputIssue[]): string =>
  [
    "Your previous answer does not match the required JSON schema.",
    "Fix exactly these problems and return the complete answer again as one JSON value that matches the schema.",
    "Keep every other value as it was. Do not invent facts to satisfy the schema.",
    "",
    ...issues.map(
      ({ path, expected, type }) => `- ${path}: expected ${expected} (${type})`,
    ),
  ].join("\n");

/**
 * The original conversation plus the invalid answer and the repair request,
 * for the same model. The caller re-guards the list before it is sent: the
 * answer is model output and may carry anything the model saw.
 */
const structuredOutputRepairMessages = <TMessage>({
  messages,
  invalidOutput,
  issues,
}: {
  messages: readonly TMessage[];
  invalidOutput: unknown;
  issues: readonly StructuredOutputIssue[];
}): (TMessage | ModelMessage)[] => [
  ...messages,
  { role: "assistant", content: JSON.stringify(invalidOutput) },
  { role: "user", content: repairInstruction(issues) },
];

const STRUCTURED_OUTPUT_RUNG = {
  NATIVE: "native",
  MODEL_REPAIR: "model_repair",
  FALLBACK_MODEL: "fallback_model",
  FALLBACK_SKIPPED: "fallback_skipped",
} as const;

type StructuredOutputRung =
  (typeof STRUCTURED_OUTPUT_RUNG)[keyof typeof STRUCTURED_OUTPUT_RUNG];

type StructuredOutputOutcome =
  | {
      type: "ok";
      rung: Exclude<
        StructuredOutputRung,
        "fallback_model" | "fallback_skipped"
      >;
    }
  | {
      type: "failed";
      rung: "output_invalid" | "repair_failed" | "fallback_skipped";
    }
  | { type: "ok" | "failed"; rung: "fallback_model"; fallbackModelId: string };

/**
 * One line per structured run that needed or tried a repair, so the repair
 * rate per model and per role is countable. A first-pass success is not
 * logged: it is the common case and the generation events already count it.
 */
const reportStructuredOutputOutcome = ({
  outcome,
  issues,
  modelId,
  provider,
  role,
}: {
  outcome: StructuredOutputOutcome;
  issues: readonly StructuredOutputIssue[];
  modelId: string;
  provider: string;
  role: string;
}): void => {
  if (outcome.type === "ok" && outcome.rung === STRUCTURED_OUTPUT_RUNG.NATIVE) {
    return;
  }
  logger.info("ai.structured_output.outcome", {
    "ai.structured_output.result": outcome.type,
    "ai.structured_output.rung": outcome.rung,
    ...(outcome.rung === STRUCTURED_OUTPUT_RUNG.FALLBACK_MODEL
      ? { "ai.structured_output.fallback_model_id": outcome.fallbackModelId }
      : {}),
    "ai.structured_output.issue_count": issues.length,
    "ai.structured_output.issue_types": [
      ...new Set(issues.map(({ type }) => type)),
    ].join(","),
    "ai.model": modelId,
    "ai.provider": provider,
    "ai.role": role,
  });
};

type OwnerValidatedSchema = StandardJSONSchemaV1<unknown, unknown> &
  StandardSchemaV1<unknown, unknown>;

/**
 * The engine validates a structured answer itself and, on a mismatch, keeps
 * only the error: the answer is gone. It is handed a validator that always
 * passes instead, so this owner validates the answer once against the
 * caller's schema (`settleStructuredOutput`) and can show the model what to
 * fix. The JSON Schema the provider is constrained with is unchanged.
 */
const ownerValidatedSchema = (
  schema: OwnerValidatedSchema,
): OwnerValidatedSchema => ({
  "~standard": {
    ...schema["~standard"],
    validate: (value) => ({ value }),
  },
});

type StructuredOutputRepairTurn = {
  invalidOutput: unknown;
  issues: readonly StructuredOutputIssue[];
};

/** What a structured request answered and the model that answered it. */
type StructuredRequestOutput = {
  model: ResolvedTanStackTextModel;
  output: unknown;
};

/**
 * A structured request's answer, validated inside its request: one that
 * breaks the schema failed that request, and `error` is bound to it. The
 * rejected output stays here, never on the error, so it reaches only the
 * repair turn.
 */
type StructuredAnswer<TOutput> =
  | { type: "valid"; model: ResolvedTanStackTextModel; value: TOutput }
  | {
      type: "invalid";
      model: ResolvedTanStackTextModel;
      output: unknown;
      issues: readonly StructuredOutputIssue[];
      error: ModelOutputInvalidError;
    };

type InvalidStructuredOutput = {
  model: ResolvedTanStackTextModel;
  output: unknown;
  issues: readonly StructuredOutputIssue[];
};

/**
 * One structured request, its answer validated in its scope like a text
 * finish (`acceptFinish`): an answer that breaks the schema ends the request
 * failed as invalid output. A repair or a fallback is a request of its own,
 * with its own sends and attempts.
 */
const answerInRequest = async <TSchema extends v.GenericSchema>({
  scope,
  outputSchema,
  send,
}: {
  scope: ProviderRequestScope;
  outputSchema: TSchema;
  send: (request: ProviderRequest) => Promise<StructuredRequestOutput>;
}): Promise<StructuredAnswer<v.InferOutput<TSchema>>> => {
  const rejected: { output: InvalidStructuredOutput | undefined } = {
    output: undefined,
  };
  const answered = await Result.tryPromise({
    try: async () =>
      await withProviderRequest(scope, async (request) => {
        const { model, output } = await send(request);
        const parsed = v.safeParse(outputSchema, output);
        if (parsed.success) {
          return { model, value: parsed.output };
        }
        rejected.output = {
          model,
          output,
          issues: structuredOutputIssues(parsed.issues),
        };
        throw new ModelOutputInvalidError({ model });
      }),
    catch: (error: unknown) => error,
  });
  if (Result.isOk(answered)) {
    return { type: "valid", ...answered.value };
  }
  const invalid = rejected.output;
  if (
    invalid !== undefined &&
    answered.error instanceof ModelOutputInvalidError
  ) {
    return {
      type: "invalid",
      model: invalid.model,
      output: invalid.output,
      issues: invalid.issues,
      error: answered.error,
    };
  }
  throw answered.error;
};

/**
 * Settles a structured answer and, when it does not match, asks the same
 * model once to fix exactly the reported issues (`structuredOutputRepairMessages`).
 * After a failed repair, a role caller can select one approved model for a
 * fresh request. Every answer passes the full schema or fails; nothing is
 * converted, filled in or dropped. All rungs share the deadline and signal.
 * Each rung is its own request; the failure the caller sees is the last
 * request's own, bound to it.
 */
const settleStructuredOutput = async <TOutput>({
  first,
  repair,
  fallback,
  role,
}: {
  first: StructuredAnswer<TOutput>;
  repair: (
    turn: StructuredOutputRepairTurn,
  ) => Promise<StructuredAnswer<TOutput>>;
  fallback?:
    | (() => {
        modelId: string;
        run: () => Promise<StructuredAnswer<TOutput>>;
      } | null)
    | undefined;
  role: string;
}): Promise<TOutput> => {
  if (first.type === "valid") {
    return first.value;
  }
  const { issues, model } = first;
  const report = (outcome: StructuredOutputOutcome) =>
    reportStructuredOutputOutcome({
      outcome,
      issues,
      modelId: model.modelId,
      provider: model.provider,
      role,
    });
  // A repair call that is cancelled, times out or fails at the provider still
  // counts as a tried repair; its own error is what the caller sees.
  const repaired = await Result.tryPromise({
    try: async () => await repair({ invalidOutput: first.output, issues }),
    catch: (error: unknown) => error,
  });
  // A repair the caller refused before it was sent was never tried; one the
  // provider reported unusable failed as invalid output, like an answer its
  // request rejected.
  let repairFailure: ModelOutputInvalidError;
  if (Result.isError(repaired)) {
    if (repaired.error instanceof DispatchRefusedError) {
      throw repaired.error;
    }
    if (!(repaired.error instanceof ModelOutputInvalidError)) {
      report({ type: "failed", rung: "repair_failed" });
      throw repaired.error;
    }
    repairFailure = repaired.error;
  } else if (repaired.value.type === "valid") {
    report({ type: "ok", rung: STRUCTURED_OUTPUT_RUNG.MODEL_REPAIR });
    return repaired.value.value;
  } else {
    repairFailure = repaired.value.error;
  }
  // Callers that own their adapter (chat-object) have no organization/role
  // resolution context. Only the role entry can choose an approved fallback.
  if (fallback === undefined) {
    report({ type: "failed", rung: "output_invalid" });
    throw repairFailure;
  }
  const candidate = fallback();
  if (candidate === null) {
    report({ type: "failed", rung: STRUCTURED_OUTPUT_RUNG.FALLBACK_SKIPPED });
    throw repairFailure;
  }
  const attempted = await Result.tryPromise({
    try: candidate.run,
    catch: (error: unknown) => error,
  });
  if (
    Result.isError(attempted) &&
    attempted.error instanceof DispatchRefusedError
  ) {
    throw attempted.error;
  }
  if (Result.isError(attempted)) {
    report({
      type: "failed",
      rung: STRUCTURED_OUTPUT_RUNG.FALLBACK_MODEL,
      fallbackModelId: candidate.modelId,
    });
    throw attempted.error;
  }
  report({
    type: attempted.value.type === "valid" ? "ok" : "failed",
    rung: STRUCTURED_OUTPUT_RUNG.FALLBACK_MODEL,
    fallbackModelId: candidate.modelId,
  });
  if (attempted.value.type === "invalid") {
    throw attempted.value.error;
  }
  return attempted.value.value;
};

/**
 * The output tokens a reply needs. A caller that must know what a request can
 * cost also states what a model the catalog does not list is held to, and the
 * size of its prompt, which such a model's stated window has to hold too.
 */
export type OutputTokenBudget =
  | number
  | {
      tokens: number;
      ifUnlistedModel: number;
      /** Asked for each request, whose prompt may have grown by a repair. */
      promptTokens: () => number;
    };

/**
 * The output allowance an answer that needs `budget` tokens asks the resolved
 * model for: the budget, bounded by the model's own allowance
 * (`chatTurnOutputTokens`). For a model the catalog does not list it is what
 * the budget states for one, within what the window its organization states
 * leaves after the prompt (1 where it leaves nothing), else `undefined`, which
 * leaves the allowance to the provider rather than guess one.
 */
export const outputTokensWithinModelLimit = (
  model: GenerationOptionsModel,
  budget: OutputTokenBudget,
): number | undefined => {
  const { ifUnlistedModel, promptTokens, tokens } =
    typeof budget === "number"
      ? { ifUnlistedModel: undefined, promptTokens: undefined, tokens: budget }
      : budget;
  for (const stated of [tokens, ifUnlistedModel]) {
    if (stated !== undefined && (!Number.isInteger(stated) || stated <= 0)) {
      return panic("An output token budget must be a positive integer");
    }
  }
  const allowance = chatTurnOutputTokens(model);
  if (allowance !== undefined) {
    return Math.min(tokens, allowance);
  }
  const window = configuredContextWindowTokens(modelRuntimeTarget(model));
  return ifUnlistedModel === undefined || window === undefined
    ? ifUnlistedModel
    : Math.max(1, Math.min(ifUnlistedModel, window - promptTokens()));
};

/**
 * The output ceiling a request to `model` carries: what `mergeGenerationOptions`
 * wrote into its options, any reasoning reservation included.
 */
export const sentOutputCeiling = (
  model: GenerationOptionsModel,
  modelOptions: TanStackModelOptions,
): number | undefined =>
  requestedOutputCeiling(
    model.deployment === undefined
      ? model.provider
      : deploymentWireProvider(model.deployment),
    modelOptions,
  );

/** The output ceiling a request with this budget will carry, before one is
 *  made: read from the options the request would be sent with. */
export const plannedOutputCeiling = (
  model: GenerationOptionsModel,
  budget: OutputTokenBudget,
): number | undefined =>
  sentOutputCeiling(
    model,
    mergeGenerationOptions({
      caching: { enabled: false, reason: "org-disabled" },
      model,
      maxOutputTokens: outputTokensWithinModelLimit(model, budget),
      serviceTier: "standard",
      temperature: undefined,
    }),
  );

const requestedOutputTokens = (
  options: {
    maxOutputTokens?: number | undefined;
    outputTokenBudget?: OutputTokenBudget | undefined;
  },
  model: GenerationOptionsModel,
): number | undefined =>
  options.outputTokenBudget === undefined
    ? options.maxOutputTokens
    : outputTokensWithinModelLimit(model, options.outputTokenBudget);

export const generateTanStackObjectForTask = async <
  TSchema extends v.GenericSchema,
>(
  options: GenerateTanStackObjectForTaskOptions<TSchema> &
    GenerationDeadlineOption,
): Promise<v.InferOutput<TSchema>> =>
  await withGenerationDeadline(
    options,
    async (abortSignal, deadlineAt, generation) =>
      await generateTanStackObjectWithin(
        {
          ...options,
          abortSignal,
          generation: generation ?? options.generation,
        },
        deadlineAt,
      ),
  );

const generateTanStackObjectWithin = async <TSchema extends v.GenericSchema>(
  {
    outputMode: _outputMode,
    outputSchema,
    ...options
  }: GenerateTanStackObjectForTaskOptions<TSchema>,
  deadlineAt: number | undefined,
): Promise<v.InferOutput<TSchema>> => {
  // Checked before the model resolves: a dispatch on a settled proof panics.
  const abortSignal = admittedDispatchSignal(options);
  const requestMessages = guardedMessagesFromInput(options);
  const abortController = abortSignal
    ? abortControllerFromSignal(abortSignal)
    : undefined;
  const threadId = Bun.randomUUIDv7();
  const run = async (
    messages: GuardedModelMessages<ModelMessage[]>,
    requestModel: ResolvedTanStackTextModel,
    scopeRequest: ProviderRequest,
  ): Promise<unknown> => {
    const analytics = options.analytics?.forModel(requestModel);
    guardStructuredOutputBudget({ model: requestModel, outputSchema });
    const tanStackOutputSchema = ownerValidatedSchema(
      toTanStackValibotSchema(
        outputSchema,
        structuredOutputProjectionOptions({
          mock: isMockTextAdapter(requestModel.adapter),
          provider: requestModel.provider,
        }),
      ),
    );
    const maxOutputTokens = requestedOutputTokens(options, requestModel);
    const generated = await Result.tryPromise({
      try: async () =>
        await withStandardServiceTierFallback({
          request: scopeRequest,
          deadlineAt,
          model: requestModel,
          // A tool the run called may already have acted when a later
          // request of its loop fails.
          sendOnce: offersTools(options.tools),
          serviceTier: options.serviceTier,
          run: async (serviceTier, request) => {
            const modelOptions = mergeGenerationOptions({
              caching: options.caching,
              model: requestModel,
              maxOutputTokens,
              serviceTier,
              temperature: options.temperature,
            });
            await checkBeforeDispatch(options.beforeEachDispatch, {
              outputCeiling: sentOutputCeiling(requestModel, modelOptions),
            });
            const sent = sendThrough(request, requestModel.adapter);
            return await generateChatObject({
              threadId,
              adapter: sent.adapter,
              messages,
              outputSchema: tanStackOutputSchema,
              tools: options.tools,
              agentLoopStrategy: options.agentLoopStrategy,
              ...systemPromptsPatch({
                caching: options.caching,
                model: requestModel,
                system: guardedSystemPrompt(options),
              }),
              modelOptions,
              middleware: [
                ...(analytics ? [analytics.middlewareFor(sent.attempt)] : []),
                ...arrayOrEmpty(options.middleware),
              ],
              ...(abortController ? { abortController } : {}),
            });
          },
        }),
      catch: (error: unknown) => error,
    });
    if (Result.isError(generated)) {
      // A cancelled run ends without a structured result, and the SDK reports
      // that as a plain error rather than an abort. The caller's signal is
      // what tells the two apart, as for text generation.
      if (abortSignal?.aborted === true) {
        throw derivedFailure(
          cancelledGenerationError(abortSignal),
          generated.error,
        );
      }
      throw generated.error;
    }
    return generated.value;
  };
  // One model request: its scope opens before its model resolves, so it
  // records the request's end however it ends, and its answer is validated
  // inside it.
  const sendRequest = async (
    messages: GuardedModelMessages<ModelMessage[]>,
    resolveModel: () => Promise<ResolvedTanStackTextModel>,
  ) =>
    await answerInRequest({
      scope: providerRequestScope({
        abortSignal: abortController?.signal,
        analytics: options.analytics,
        generation: options.generation,
      }),
      outputSchema,
      send: async (request) => {
        const requestModel = await resolveModel();
        return {
          model: requestModel,
          output: await run(messages, requestModel, request),
        };
      },
    });
  const first = await sendRequest(
    requestMessages,
    async () => await resolveDispatchModel(options, abortSignal),
  );
  const { model } = first;

  return await settleStructuredOutput({
    first,
    // The repair turn carries model output, so the whole list is guarded
    // again rather than appended to the already guarded one.
    repair: async (turn) =>
      await sendRequest(
        guardModelMessages({
          messages: structuredOutputRepairMessages({
            ...turn,
            messages: messagesFromInput(options),
          }),
          workspaceIds: options.tenantWorkspaceIds,
        }),
        async () => await Promise.resolve(model),
      ),
    fallback: () => {
      const modelId = getStructuredOutputFallbackModelId({
        ...options,
        failedModelId: model.modelId,
        modelTier: options.admission.modelTier,
      });
      if (modelId === null) {
        return null;
      }
      return {
        modelId,
        // Reuse the same admission and policy, with a fresh request carrying
        // only the original guarded conversation to the other model.
        run: async () =>
          await sendRequest(requestMessages, async () => {
            admittedDispatchSignal(options);
            const fallbackModel = await resolveDispatchModel(
              { ...options, modelId },
              abortSignal,
            );
            // Custom resolvers may pin an adapter instead of honoring
            // overrides. Prove the selected identity before sending the
            // conversation again.
            if (
              `${fallbackModel.provider}::${fallbackModel.modelId}` !== modelId
            ) {
              throw new ModelOutputInvalidError({ model: fallbackModel });
            }
            return fallbackModel;
          }),
      };
    },
    role: options.task,
  });
};

export const streamTanStackObjectForTask = async function* <
  TSchema extends v.GenericSchema,
>({
  outputMode: _outputMode,
  outputSchema,
  ...options
}: GenerateTanStackObjectForTaskOptions<TSchema> &
  StreamingDispatchOptions): AsyncIterable<
  TanStackStructuredOutputEvent<v.InferOutput<TSchema>>
> {
  // Checked before the model resolves: a dispatch on a settled proof panics.
  const abortSignal = admittedDispatchSignal(options);
  const requestMessages = guardedMessagesFromInput(options);
  const abortController = abortSignal
    ? abortControllerFromSignal(abortSignal)
    : undefined;

  yield* streamTanStackStructuredOutput({
    abortController,
    analytics: options.analytics,
    caching: options.caching,
    generation: options.generation,
    outputTokens: {
      maxOutputTokens: options.maxOutputTokens,
      outputTokenBudget: options.outputTokenBudget,
    },
    messages: requestMessages,
    resolveModel: async () => await resolveDispatchModel(options, abortSignal),
    outputSchema,
    serviceTier: options.serviceTier,
    system: guardedSystemPrompt(options),
    temperature: options.temperature,
  });
};

// The SDK's non-streaming adapter fallback emits only the error message.
// Preserve a configured refusal before its status and code are discarded.
const streamChatObjectWithManagedErrors = async function* (
  options: Parameters<typeof streamChatObject>[0],
) {
  if (options.adapter.structuredOutputStream) {
    yield* streamChatObject(options);
    return;
  }

  let failure: { error: unknown } | undefined;
  const structuredOutput = async (
    structuredOptions: Parameters<AnyTextAdapter["structuredOutput"]>[0],
  ) => {
    const result = await Result.tryPromise({
      try: async () =>
        await options.adapter.structuredOutput(structuredOptions),
      catch: (error) => error,
    });
    if (Result.isOk(result)) {
      return result.value;
    }
    if (hasManagedProviderUnavailableCode(result.error)) {
      failure = { error: result.error };
    }
    throw result.error;
  };
  const adapter = new Proxy(options.adapter, {
    get: (target, key) => {
      if (key === "structuredOutput") {
        return structuredOutput;
      }
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      const bound: unknown = value.bind(target);
      return bound;
    },
  });

  for await (const chunk of streamChatObject({ ...options, adapter })) {
    if (chunk.type === EventType.RUN_ERROR && failure !== undefined) {
      throw failure.error;
    }
    yield chunk;
  }
};

/** A structured request's text, and its answer once validated inside it. */
type StructuredRequestChunk<TOutput> =
  | { type: "text"; delta: string }
  | {
      type: "complete";
      object: TOutput;
      raw: string;
      reasoning: string | undefined;
    };

const streamTanStackStructuredOutput = async function* <
  TSchema extends v.GenericSchema,
>({
  abortController,
  analytics,
  caching,
  generation,
  outputTokens,
  messages,
  resolveModel,
  outputSchema,
  serviceTier,
  system,
  temperature,
}: {
  abortController: AbortController | undefined;
  analytics: TanStackAIAnalyticsCallbacks | undefined;
  caching: CachingDecision;
  generation: GenerationHandle | undefined;
  outputTokens: {
    maxOutputTokens: number | undefined;
    outputTokenBudget: OutputTokenBudget | undefined;
  };
  messages: GuardedModelMessages<ModelMessage[]>;
  /** Resolves the request's model, inside its scope. */
  resolveModel: () => Promise<ResolvedTanStackTextModel>;
  outputSchema: TSchema;
  serviceTier: AIRequestServiceTier;
  system: GuardedSystemPrompt | undefined;
  temperature: number | undefined;
}): AsyncIterable<TanStackStructuredOutputEvent<v.InferOutput<TSchema>>> {
  const threadId = Bun.randomUUIDv7();
  let completed = false;
  let rawJson = "";
  // The request: its scope opens before its model resolves, so it records
  // the request's end however it ends. Reading its chunks stays outside it.
  const chunks = async function* (
    scopeRequest: ProviderRequest,
  ): AsyncIterable<StructuredRequestChunk<v.InferOutput<TSchema>>> {
    const model = await resolveModel();
    guardStructuredOutputBudget({ model, outputSchema });
    // No repair turn here: the caller has already been shown the partial
    // answer, so a mismatch ends the stream as `ModelOutputInvalidError`.
    const tanStackOutputSchema = ownerValidatedSchema(
      toTanStackValibotSchema(
        outputSchema,
        structuredOutputProjectionOptions({
          mock: isMockTextAdapter(model.adapter),
          provider: model.provider,
        }),
      ),
    );
    const maxOutputTokens = requestedOutputTokens(outputTokens, model);
    const answer = iterateWithStandardServiceTierFallback({
      request: scopeRequest,
      model,
      serviceTier,
      stream: (requestedServiceTier, request) => {
        const sent = sendThrough(request, model.adapter);
        return streamChatObjectWithManagedErrors({
          threadId,
          adapter: sent.adapter,
          messages,
          outputSchema: tanStackOutputSchema,
          ...systemPromptsPatch({
            caching,
            model,
            system,
          }),
          modelOptions: mergeGenerationOptions({
            caching,
            model,
            maxOutputTokens,
            serviceTier: requestedServiceTier,
            temperature,
          }),
          ...(analytics
            ? { middleware: [analytics.middlewareFor(sent.attempt)] }
            : {}),
          ...(abortController ? { abortController } : {}),
        });
      },
      onChunk: (chunk) => {
        if (
          chunk.type === EventType.TEXT_MESSAGE_CONTENT ||
          (chunk.type === EventType.CUSTOM &&
            chunk.name === "structured-output.complete")
        ) {
          return chunk;
        }
        return undefined;
      },
    });
    // The answer is validated inside its request, as it arrives: one that
    // breaks the schema fails the request as invalid output and stops
    // reading its run there. A Valibot issue can quote the model's output,
    // so the failure carries a fixed message instead.
    for await (const chunk of answer) {
      if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
        yield { type: "text", delta: chunk.delta };
        continue;
      }
      const parsed = v.safeParse(outputSchema, chunk.value.object);
      if (!parsed.success) {
        throw new ModelOutputInvalidError({ model });
      }
      yield {
        type: "complete",
        object: parsed.output,
        raw: chunk.value.raw,
        reasoning: chunk.value.reasoning,
      };
    }
  };

  for await (const chunk of streamProviderRequest(
    providerRequestScope({
      abortSignal: abortController?.signal,
      analytics,
      generation,
    }),
    chunks,
  )) {
    if (chunk.type === "text" && chunk.delta.length > 0) {
      rawJson += chunk.delta;
      const partial =
        parseStructuredOutputPartial<v.InferOutput<TSchema>>(rawJson);
      if (partial !== undefined) {
        yield {
          type: "partial",
          delta: chunk.delta,
          partial,
          raw: rawJson,
        };
        continue;
      }

      yield { type: "delta", delta: chunk.delta };
      continue;
    }

    if (chunk.type !== "complete") {
      continue;
    }

    completed = true;
    yield {
      type: "complete",
      object: chunk.object,
      raw: chunk.raw,
      ...(chunk.reasoning === undefined ? {} : { reasoning: chunk.reasoning }),
    };
  }

  if (!completed) {
    throw new HandlerError({
      status: 502,
      code: "internal_error",
      message: "TanStack AI structured output stream ended before completion.",
    });
  }
};

const parseStructuredOutputPartial = <TOutput>(
  rawJson: string,
): TanStackStructuredOutputPartial<TOutput> | undefined => {
  const parsed: unknown = parsePartialJSON(rawJson);
  if (parsed === undefined || parsed === null) {
    return undefined;
  }

  if (!isStructuredOutputPartial<TOutput>(parsed)) {
    return undefined;
  }
  return parsed;
};

const isStructuredOutputPartial = <TOutput>(
  value: unknown,
): value is TanStackStructuredOutputPartial<TOutput> =>
  typeof value === "object" && value !== null;

export const resolveTanStackTextModel = async (
  options: ResolveTextModelOptions,
  credentials: ReturnType<
    typeof getManagedOpenRouterCredentialProvider
  > = getManagedOpenRouterCredentialProvider(options.admission.modelTier),
): Promise<ResolvedTanStackTextModel> => {
  // Every inference path resolves its model here with the proof that its
  // action was admitted; the type requires the proof, this binds it to the
  // organization the model serves.
  assertModelDispatchScope(options);
  const {
    admission: { modelTier },
    modelId,
    organizationId,
    orgAIConfig,
    reasoningEffort,
    reasoningEffortDefault,
    task,
    overrideGroup,
    ...policy
  } = options;
  const lookup: ModelLookup =
    overrideGroup === undefined ? { task } : { overrideGroup };
  // Every inference path (chat, subagents, field generators, workflow
  // batches) resolves its model here, so this is the one seam where a
  // request is classified `ai` for the split latency SLO — a new AI
  // endpoint cannot forget to classify itself. No-op outside a request
  // scope (background workers).
  markAiRequest();

  let managedOpenRouterCredential: ManagedOpenRouterCredential | undefined;
  if (!orgAIConfig && !mockAnswersForOrganization(orgAIConfig)) {
    const info = modelId
      ? getTanStackTextModelInfoById(
          modelId,
          orgAIConfig,
          modelLookupTask(lookup),
          { dataClass: policy.dataClass, modelTier },
        )
      : getTanStackTextModelInfoForLookup(lookup, orgAIConfig, {
          organizationId,
          modelTier,
          ...policy,
        });
    if (info.provider === "openrouter") {
      const availability = checkManagedProviderAvailable(
        info.provider,
        policy.dataClass,
      );
      if (Result.isError(availability)) {
        throw availability.error;
      }
      const configuration = getManagedOpenRouterConfiguration(modelTier);
      const credential = await credentials.get();
      if (Result.isError(credential)) {
        throw credential.error;
      }
      if (configuration.type === "unavailable") {
        throw managedProviderUnavailable("openrouter");
      }
      managedOpenRouterCredential =
        configuration.type === "static"
          ? { type: "static", apiKey: credential.value }
          : {
              type: "federated",
              apiKey: credential.value,
              invalidate: () => credentials.invalidate(credential.value),
            };
    }
  }

  if (overrideGroup !== undefined) {
    return getTanStackTextModelForOverrideGroup(overrideGroup, orgAIConfig, {
      organizationId,
      modelTier,
      managedOpenRouterCredential,
      ...policy,
    });
  }
  return modelId
    ? getTanStackTextModelById(modelId, orgAIConfig, {
        task,
        organizationId,
        modelTier,
        reasoningEffort,
        reasoningEffortDefault,
        managedOpenRouterCredential,
        ...policy,
      })
    : getTanStackTextModelForTask(task, orgAIConfig, {
        organizationId,
        modelTier,
        reasoningEffortDefault,
        managedOpenRouterCredential,
        ...policy,
      });
};

const messagesFromInput = (
  input: GenerateTanStackInputOptions,
): ModelMessage[] => {
  if ("messages" in input) {
    return input.messages;
  }
  return [{ role: "user", content: input.prompt }];
};

/**
 * The model-ingress seam for every non-chat model call: the dispatch helpers
 * below accept only guarded surfaces, so a new generation path cannot reach a
 * provider with unredacted tenant ids in its messages or system prompt.
 */
const guardedMessagesFromInput = (
  options: TanStackTextForTaskOptions,
): GuardedModelMessages<ModelMessage[]> =>
  guardModelMessages({
    messages: messagesFromInput(options),
    workspaceIds: options.tenantWorkspaceIds,
  });

const guardedSystemPrompt = ({
  system,
  systemPromptOrigin = "embeds-untrusted",
  tenantWorkspaceIds,
}: Pick<
  GenerateTanStackBaseOptions,
  "system" | "systemPromptOrigin" | "tenantWorkspaceIds"
>): GuardedSystemPrompt | undefined => {
  if (system === undefined) {
    return undefined;
  }
  return systemPromptOrigin === "server-built"
    ? guardModelSystemPrompt({ system, workspaceIds: tenantWorkspaceIds })
    : redactModelSystemPrompt({ system, workspaceIds: tenantWorkspaceIds });
};

export const abortControllerFromSignal = (
  signal: AbortSignal,
): AbortController => {
  const controller = new AbortController();
  const abort = () => {
    controller.abort(signal.reason);
  };
  if (signal.aborted) {
    abort();
    return controller;
  }
  signal.addEventListener("abort", abort, { once: true });
  return controller;
};

const PROVIDER_CACHE_KEY_MAX = 64;

const hashCacheScopeKey = (raw: string): string =>
  hashSha256Hex(raw).slice(0, PROVIDER_CACHE_KEY_MAX);

/**
 * The request's system prompt. A layered prompt (a chat turn's) is split at
 * its layer ends for a provider that caches at markers
 * (`PROVIDER_PROMPT_CACHING`): the static and organization layers each end in
 * a marker, and the per-user and per-turn tail carries none. Every other
 * provider, and every request with caching off, receives one string, the
 * layers joined. A plain prompt keeps its single end-of-prompt marker on
 * Anthropic.
 */
export const systemPromptsPatch = ({
  caching,
  model,
  system,
}: {
  caching: CachingDecision;
  model: ModelRuntimeTarget;
  system: string | LayeredSystemPrompt | undefined;
}): { systemPrompts?: SystemPrompt[] } => {
  if (system === undefined) {
    return {};
  }
  const joined =
    typeof system === "string" ? system : joinLayeredSystemPrompt(system);
  if (!joined) {
    return {};
  }

  const cacheControl = tanStackCacheControl(caching);
  if (!cacheControl) {
    return { systemPrompts: [joined] };
  }

  if (typeof system === "string") {
    return modelPromptCaching(modelRuntimeTarget(model)).mechanism ===
      "breakpoints"
      ? {
          systemPrompts: [
            { content: system, metadata: { cache_control: cacheControl } },
          ],
        }
      : { systemPrompts: [joined] };
  }

  if (!usesCacheMarkers(model)) {
    return { systemPrompts: [joined] };
  }

  // A provider rejects an empty text block, so an empty layer is left out,
  // and its marker with it.
  const marked = [system.static, system.organization]
    .filter((layer) => layer.length > 0)
    .map((layer): SystemPrompt => ({
      content: layer,
      metadata: { cache_control: cacheControl },
    }));
  return {
    systemPrompts: system.turn.length === 0 ? marked : [...marked, system.turn],
  };
};

/**
 * The request-level marker a layered request adds where the provider caches at
 * markers. It lands on the request's last block, so it moves forward with the
 * conversation: each request reads the prefix the request before it wrote,
 * which is what caches history and every tool-loop iteration.
 */
const conversationCacheControl = ({
  cacheConversation,
  caching,
  model,
}: {
  cacheConversation: boolean;
  caching: CachingDecision;
  model: ModelRuntimeTarget;
}) => {
  const cacheControl = tanStackCacheControl(caching);
  return cacheConversation &&
    cacheControl !== undefined &&
    usesCacheMarkers(model)
    ? cacheControl
    : undefined;
};

const usesCacheMarkers = (model: ModelRuntimeTarget): boolean =>
  promptCachingUsesBreakpoints({
    caching: modelPromptCaching(modelRuntimeTarget(model)),
    modelId: model.modelId,
  });

type AnthropicThinkingOption = Extract<
  ResolvedTanStackTextModel,
  { provider: "anthropic" }
>["modelOptions"]["thinking"];

/**
 * Extended-thinking tokens an Anthropic request must carry on top of its
 * output allowance.
 *
 * `max_tokens` bounds reasoning and visible output together, and the budget
 * form is only valid while `budget_tokens` stays below it. Callers size
 * `maxOutputTokens` for the reply alone, so the reservation is added to that
 * allowance instead of being taken out of it. The adaptive form reserves
 * nothing: it declares no budget, and the model sizes its own reasoning
 * inside `max_tokens`.
 */
const anthropicThinkingReservation = (
  thinking: AnthropicThinkingOption,
): number => {
  if (thinking?.type !== "enabled") {
    return 0;
  }
  // The SDK deprecates this field for newer adaptive-thinking models, but its
  // enabled branch still requires it for older models. Widen before checking
  // the external option shape so using that supported branch needs no waiver.
  const enabledThinking: object = thinking;
  if (
    !("budget_tokens" in enabledThinking) ||
    typeof enabledThinking.budget_tokens !== "number"
  ) {
    return panic("Enabled Anthropic thinking requires a numeric token budget");
  }
  return enabledThinking.budget_tokens;
};

/** The thinking a Messages API request asks for, on any provider that sends one. */
const anthropicThinking = (
  model: GenerationOptionsModel,
): AnthropicThinkingOption => {
  switch (model.provider) {
    case "anthropic":
      return model.modelOptions.thinking;
    case "azure_foundry":
      switch (model.deploymentFamily) {
        case "anthropic":
          return model.modelOptions.thinking;
        case "openai":
          return undefined;
        default:
          model satisfies never;
          return panic("Unhandled Azure AI Foundry model family");
      }
    case "bedrock":
    case "google":
    case "mistral":
    case "openai":
    case "openrouter":
    case "openai_compatible":
      return undefined;
    default:
      model satisfies never;
      return panic("Unhandled model provider");
  }
};

/**
 * Reasoning tokens a request reserves on top of the reply's allowance, per
 * reasoning effort. Gemini (`maxOutputTokens`), OpenAI (`max_output_tokens`)
 * and OpenRouter (`max_completion_tokens`) count a thinking model's reasoning
 * inside the one output ceiling and take a level rather than a token budget,
 * so a short reply's allowance (a title, a handful of search terms) is
 * otherwise spent on reasoning before the reply starts, and the run stops at
 * the ceiling with no answer. A reservation is a ceiling, not a spend: usage
 * bills what the model used.
 */
const REASONING_RESERVATION_BY_EFFORT = {
  none: 0,
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 16_384,
  xhigh: 32_768,
  max: 32_768,
} as const satisfies Record<ReasoningEffort, number>;

const reasoningEffortSchema = v.picklist(REASONING_EFFORTS);

type ReasoningCeilingModel = Extract<
  GenerationOptionsModel,
  { provider: "google" | "openai" | "openrouter" }
>;

type AzureOpenAIModel = Extract<
  GenerationOptionsModel,
  { provider: "azure_foundry"; deploymentFamily: "openai" }
>;

/**
 * The effort a request runs at: the one it sends, else the model's published
 * default (a reasoning model left without a level still reasons).
 */
const requestReasoningEffort = (
  model: ReasoningCeilingModel,
): ReasoningEffort => {
  const fallback = getModelDefaultReasoningEffort(model.modelId) ?? "none";
  if (model.provider !== "google") {
    return model.modelOptions.reasoning?.effort ?? fallback;
  }
  const level = model.modelOptions.thinkingConfig?.thinkingLevel;
  return level === undefined
    ? fallback
    : v.parse(reasoningEffortSchema, level.toLowerCase());
};

/**
 * The output ceiling a request sends for a reply sized `maxOutputTokens`: the
 * allowance plus the reasoning reservation, bounded by the model's catalog
 * output limit and never below the allowance itself.
 */
const ceilingWithin = ({
  effort,
  limit,
  maxOutputTokens,
}: {
  effort: ReasoningEffort;
  limit: number | undefined;
  maxOutputTokens: number;
}): number => {
  const reserved = maxOutputTokens + REASONING_RESERVATION_BY_EFFORT[effort];
  return limit === undefined
    ? reserved
    : Math.max(maxOutputTokens, Math.min(reserved, limit));
};

const reasoningCeiling = (
  model: ReasoningCeilingModel,
  maxOutputTokens: number,
): number =>
  ceilingWithin({
    effort: requestReasoningEffort(model),
    limit: getOutputTokenLimit(model.modelId),
    maxOutputTokens,
  });

/**
 * The output ceiling an Azure OpenAI deployment's request sends. A deployment
 * of a catalogued model is sized like that model on OpenAI. Any other may
 * serve a reasoning model, which reasons at its default (medium) effort when
 * stella sends none, and reasoning counts toward the same ceiling; the
 * medium reservation keeps the reply from being cut by it.
 */
const azureOpenAICeiling = (
  model: AzureOpenAIModel,
  maxOutputTokens: number,
): number => {
  const { catalogModelId } = model.deployment;
  return ceilingWithin({
    effort:
      model.modelOptions.reasoning?.effort ??
      (catalogModelId === undefined
        ? "medium"
        : (getModelDefaultReasoningEffort(catalogModelId) ?? "none")),
    limit: modelOutputTokenLimit(modelRuntimeTarget(model)),
    maxOutputTokens,
  });
};

/**
 * A chat turn's output allowance for one model call: the model's catalog
 * output limit, less what an Anthropic thinking budget reserves inside the
 * same `max_tokens`, so the request never asks for more than the model can
 * emit (`mergeGenerationOptions` adds the reservation back). `undefined` for a
 * model the catalog does not list, which leaves the allowance to the
 * provider's default instead of a guessed cap that could cut replies short.
 * A thinking budget at or above the limit leaves no request that fits it
 * (Anthropic needs `max_tokens` above the budget), so the smallest valid
 * request is sent and the misfit is logged; no offered model reaches it.
 */
export const chatTurnOutputTokens = (
  model: GenerationOptionsModel,
): number | undefined => {
  // A deployment name is not a catalog id, even when it reads like one: a
  // deployment's limit is its underlying model's, when stella knows it.
  const limit = modelOutputTokenLimit(modelRuntimeTarget(model));
  if (limit === undefined) {
    return undefined;
  }
  const reservation = anthropicThinkingReservation(anthropicThinking(model));
  const allowance = limit - reservation;
  if (allowance > 0) {
    return allowance;
  }
  logger.warn("tanstack_ai.output_allowance_clamped", {
    "ai.model": model.modelId,
    "ai.output_limit": limit,
    "ai.provider": model.provider,
    "ai.thinking_reservation": reservation,
  });
  return 1;
};

/**
 * A Messages API request's options, on Anthropic or on a Claude deployment:
 * the output ceiling carries the thinking budget on top of the reply, and a
 * layered request gets the request-level cache marker.
 */
const messagesApiGenerationOptions = ({
  modelOptions,
  maxOutputTokens,
  temperatureOverride,
  conversationMarker,
}: {
  modelOptions: TanStackModelOptions<"anthropic">;
  maxOutputTokens: number | undefined;
  temperatureOverride: { temperature?: number };
  conversationMarker: ReturnType<typeof conversationCacheControl>;
}): TanStackModelOptions<"anthropic"> => ({
  ...modelOptions,
  ...(maxOutputTokens === undefined
    ? {}
    : {
        [OUTPUT_CEILING_OPTION.anthropic]:
          maxOutputTokens + anthropicThinkingReservation(modelOptions.thinking),
      }),
  ...temperatureOverride,
  ...(conversationMarker === undefined
    ? {}
    : { cache_control: conversationMarker }),
});

export const mergeGenerationOptions = ({
  cacheConversation = false,
  caching,
  model,
  maxOutputTokens,
  serviceTier,
  temperature,
}: {
  /**
   * The request carries a layered system prompt (a chat turn), so a provider
   * that caches at markers gets the request-level marker too.
   */
  cacheConversation?: boolean | undefined;
  caching: CachingDecision;
  model: GenerationOptionsModel;
  maxOutputTokens: number | undefined;
  serviceTier: AIRequestServiceTier;
  temperature: number | undefined;
}): TanStackModelOptions => {
  const conversationMarker = conversationCacheControl({
    cacheConversation,
    caching,
    model,
  });
  // Caller temperature overrides only apply where the task builder
  // itself emitted a temperature. Builder omission is always
  // deliberate — the provider's endpoint takes no temperature
  // (`PROVIDER_SAMPLING_FIELDS`), the model rejects, deprecates, or ignores
  // sampling overrides (`MODEL_TEMPERATURE_POLICIES`), the id is
  // uncatalogued, or the task runs a thinking/reasoning mode that is
  // incompatible with temperature. The suppression is
  // logged so a caller's explicit setting never disappears without a
  // trace.
  const builderEmittedTemperature = "temperature" in model.modelOptions;
  if (temperature !== undefined && !builderEmittedTemperature) {
    logger.debug("tanstack_ai.temperature_suppressed", {
      "ai.model": model.modelId,
      "ai.provider": model.provider,
    });
  }
  const temperatureOverride =
    temperature !== undefined && builderEmittedTemperature
      ? { temperature }
      : {};
  switch (model.provider) {
    case "google":
      return {
        ...model.modelOptions,
        ...(maxOutputTokens === undefined
          ? {}
          : {
              [OUTPUT_CEILING_OPTION.google]: reasoningCeiling(
                model,
                maxOutputTokens,
              ),
            }),
        ...temperatureOverride,
        ...googleServiceTierOptions(serviceTier),
      };
    case "anthropic":
      return messagesApiGenerationOptions({
        modelOptions: model.modelOptions,
        maxOutputTokens,
        temperatureOverride,
        conversationMarker,
      });
    case "bedrock":
      return {
        ...model.modelOptions,
        ...(maxOutputTokens === undefined
          ? {}
          : { [OUTPUT_CEILING_OPTION.bedrock]: maxOutputTokens }),
        ...temperatureOverride,
      };
    case "mistral":
      return {
        ...model.modelOptions,
        ...(maxOutputTokens === undefined
          ? {}
          : { [OUTPUT_CEILING_OPTION.mistral]: maxOutputTokens }),
        ...temperatureOverride,
      };
    case "openai":
      return {
        ...model.modelOptions,
        ...(maxOutputTokens === undefined
          ? {}
          : {
              [OUTPUT_CEILING_OPTION.openai]: reasoningCeiling(
                model,
                maxOutputTokens,
              ),
            }),
        ...temperatureOverride,
        ...openAICacheOptions(caching, model.modelId),
        ...openAIServiceTierOptions(serviceTier),
      };
    case "openrouter":
      return {
        ...model.modelOptions,
        ...(maxOutputTokens === undefined
          ? {}
          : {
              [OUTPUT_CEILING_OPTION.openrouter]: reasoningCeiling(
                model,
                maxOutputTokens,
              ),
            }),
        ...temperatureOverride,
        ...openRouterServiceTierOptions(serviceTier),
        ...(conversationMarker === undefined
          ? {}
          : { cacheControl: conversationMarker }),
      };
    case "azure_foundry":
      switch (model.deploymentFamily) {
        case "openai":
          return {
            ...model.modelOptions,
            ...(maxOutputTokens === undefined
              ? {}
              : {
                  [OUTPUT_CEILING_OPTION[
                    AZURE_FOUNDRY_FAMILY_RUNTIME.openai.wire
                  ]]: azureOpenAICeiling(model, maxOutputTokens),
                }),
            ...temperatureOverride,
          };
        case "anthropic":
          return messagesApiGenerationOptions({
            modelOptions: model.modelOptions,
            maxOutputTokens,
            temperatureOverride,
            conversationMarker,
          });
        default:
          model satisfies never;
          return panic("Unhandled Azure AI Foundry model family");
      }
    case "openai_compatible":
      return {
        ...model.modelOptions,
        ...(maxOutputTokens === undefined
          ? {}
          : {
              [OUTPUT_CEILING_OPTION[deploymentWireProvider(model.deployment)]]:
                maxOutputTokens,
            }),
        ...temperatureOverride,
      };
    default: {
      model satisfies never;
      return panic(`Unhandled model: ${String(model)}`);
    }
  }
};

const isDeferredServiceTier = (serviceTier: AIRequestServiceTier): boolean =>
  serviceTier === "flex" || serviceTier === "batch";

// `prompt_cache_retention` is omitted because no explicit value is valid across
// this catalogue: gpt-5.5 accepts only "24h", while OpenAI's extended-retention
// model list does not include gpt-5.4-mini, so "24h" is not
// portable either. Omission takes the provider default, which also adapts to
// the org's data-retention posture: "24h" without ZDR, "in_memory" with it.
// Retention is a per-model capability (gpt-5.6+ replaces this field with
// `prompt_cache_options.ttl`), so a retention policy belongs in the model
// catalogue, not here.
const openAICacheOptions = (
  caching: CachingDecision,
  modelId: string,
): Pick<ResponseCreateParams, "prompt_cache_key" | "prompt_cache_options"> => {
  // GPT-5.6+ accepts request-wide mode; older models only cache implicitly.
  // https://developers.openai.com/api/docs/guides/prompt-caching
  const version = /^gpt-(\d+)(?:\.(\d+))?/u.exec(modelId);
  const major = parseIntegerToken(version?.[1], { sign: "unsigned" });
  const minor = parseIntegerToken(version?.[2] ?? "0", { sign: "unsigned" });
  const supportsMode =
    major.isOk() &&
    minor.isOk() &&
    (major.value > 5 || (major.value === 5 && minor.value >= 6));
  return {
    // The shared runtime suppresses SDK cache defaults and generated keys.
    // Native model options win over the adapter's explicit-only default:
    // enabled requests keep Stella's implicit caching; disabled requests have
    // no breakpoints, so explicit-only mode creates no cache reads or writes.
    ...(supportsMode && {
      prompt_cache_options: {
        mode: caching.enabled ? "implicit" : "explicit",
      },
    }),
    ...(caching.enabled &&
      caching.scopeKey !== null && {
        prompt_cache_key: hashCacheScopeKey(caching.scopeKey),
      }),
  };
};

const openAIServiceTierOptions = (
  serviceTier: AIRequestServiceTier,
): Pick<OpenAITextProviderOptions, "service_tier"> => ({
  service_tier: isDeferredServiceTier(serviceTier) ? "flex" : "default",
});

const openRouterServiceTierOptions = (
  serviceTier: AIRequestServiceTier,
): Pick<TanStackModelOptions<"openrouter">, "serviceTier"> => ({
  serviceTier: isDeferredServiceTier(serviceTier) ? "flex" : "default",
});

const googleServiceTierOptions = (
  serviceTier: AIRequestServiceTier,
): Pick<TanStackModelOptions<"google">, "serviceTier"> => ({
  serviceTier: isDeferredServiceTier(serviceTier) ? "flex" : "standard",
});

/**
 * A `RUN_ERROR` as a wrapped run hands it out: the fixed provider-call message
 * and the classified kind as its code, plus the usage the provider billed
 * before the run failed. The provider's own message, code and raw event stay
 * behind, so a consumer that persists or forwards the chunk carries only these.
 */
type TanStackRunErrorChunk = Pick<RunErrorEvent, "type" | "timestamp"> & {
  message: typeof PROVIDER_CALL_ERROR_MESSAGE;
  code: AIErrorKind;
  usage?: TokenUsage;
};

type TanStackChatRunChunk =
  | Exclude<
      PublicStreamChunk,
      { type: EventType.RUN_ERROR } | { type: "RUN_ERROR" }
    >
  | TanStackRunErrorChunk;

const tanStackRunErrorChunk = (
  chunk: RunErrorEvent,
  model: ResolvedTanStackTextModel,
): TanStackRunErrorChunk => {
  const usage = tokenUsageFromTerminalChunk(chunk);
  return derivedFailure(
    {
      type: EventType.RUN_ERROR,
      ...(chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp }),
      message: PROVIDER_CALL_ERROR_MESSAGE,
      code: tanStackRunError(chunk, model).kind,
      ...(usage === undefined ? {} : { usage }),
    },
    chunk,
  );
};

/**
 * Stream a chat run whose chunks a caller consumes itself (a subagent's tool
 * loop). A `RUN_ERROR` arrives projected to {@link TanStackRunErrorChunk}, and
 * a thrown failure leaves through `withRecoveredProviderStatus`, so neither
 * carries provider text.
 *
 * @yields The run's chunks, with each `RUN_ERROR` projected.
 */
export const streamTanStackChatRun = async function* (
  admitted: AdmittedChatRunOptions,
): AsyncIterable<TanStackChatRunChunk> {
  const { model, ...options } = admittedChatRunOptions(admitted);
  try {
    for await (const chunk of retriedChatRunChunks(admitted)) {
      yield chunk.type === EventType.RUN_ERROR
        ? tanStackRunErrorChunk(chunk, model)
        : chunk;
    }
  } catch (error) {
    throw withRecoveredProviderStatus({
      error,
      model,
      abortSignal: options.abortController?.signal,
    });
  }
};

type ChatObjectMessages = NonNullable<StreamChatChunksOptions["messages"]>;

type GenerateTanStackChatObjectOptions<TSchema extends v.GenericSchema> =
  AdmittedChatRunOptions & {
    outputSchema: TSchema;
    /** Tenant set the repair turn is guarded with; it carries model output. */
    tenantWorkspaceIds: readonly SafeId<"workspace">[];
  };

/**
 * The awaited structured-output run for a caller that assembles its own chat
 * options (tools, an agent loop). Failures leave through
 * `withRecoveredProviderStatus` and the output is parsed against `outputSchema`.
 */
export const generateTanStackChatObject = async <
  TSchema extends v.GenericSchema,
>({
  outputSchema,
  tenantWorkspaceIds,
  ...admitted
}: GenerateTanStackChatObjectOptions<TSchema>): Promise<
  v.InferOutput<TSchema>
> => {
  const { model, ...options } = admittedChatRunOptions(admitted);
  const { analytics } = admitted;
  const requestMessages: ChatObjectMessages =
    options.messages ?? panic("A structured chat run needs its messages");
  const run = async (messages: ChatObjectMessages) =>
    await answerInRequest({
      scope: providerRequestScope({
        abortSignal: options.abortController?.signal,
        analytics,
        generation: undefined,
      }),
      outputSchema,
      send: async (scopeRequest) => ({
        model,
        output: await withStandardServiceTierFallback({
          request: scopeRequest,
          model,
          // A tool the run called may already have acted when a later request
          // of its loop fails.
          sendOnce: offersTools(options.tools),
          // The caller's model options carry its tier; nothing falls back here.
          serviceTier: "standard",
          run: async (_serviceTier, request) => {
            const sentRun = sendThrough(request, options.adapter);
            const sent =
              analytics === undefined
                ? []
                : [analytics.middlewareFor(sentRun.attempt)];
            return await generateChatObject({
              ...options,
              adapter: sentRun.adapter,
              middleware:
                options.middleware === undefined
                  ? sent
                  : [...sent, ...options.middleware],
              messages,
              outputSchema: ownerValidatedSchema(
                toTanStackValibotSchema(outputSchema),
              ),
            });
          },
        }),
      }),
    });
  return await settleStructuredOutput({
    first: await run(requestMessages),
    repair: async (turn) =>
      await run(
        guardModelMessages({
          messages: structuredOutputRepairMessages({
            ...turn,
            messages: requestMessages,
          }),
          workspaceIds: tenantWorkspaceIds,
        }),
      ),
    role: "chat-object",
  });
};
