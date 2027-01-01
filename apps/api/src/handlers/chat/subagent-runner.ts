import { EventType, maxIterations } from "@tanstack/ai";
import type { ChatMiddleware, TokenUsage, UIMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";

import type { ModelTask, ReasoningEffort } from "@stll/ai-catalog";
import type { AIErrorKind } from "@stll/api-contract";

import type { SafeDb } from "@/api/db/safe-db-types";
import { classifyChatPartForPersistence } from "@/api/handlers/chat/chat-message-parts";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import {
  deanonymizeFromBoundary,
  deanonymizeUnknownStringsFromBoundary,
  prepareMessagesForThirdParty,
  prepareTextForThirdParty,
  prepareToolsForThirdParty,
  reserveThirdPartyBoundarySourcePlaceholders,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { AIRequestServiceTier, OrgAIConfig } from "@/api/lib/ai-config";
import { getTemperatureForTask, resolveCaching } from "@/api/lib/ai-config";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { chatRequestOptions } from "@/api/lib/chat/chat-request";
import {
  type ChatToolMap,
  chatToolMapToArray,
} from "@/api/lib/chat/chat-tool-types";
import { withoutTaggedReadings } from "@/api/lib/chat/document-reading-projection";
import {
  guardModelMessages,
  guardModelToolSchemas,
  redactModelSystemPrompt,
} from "@/api/lib/chat/model-ingress-guard";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import { finishReasonOf } from "@/api/lib/chat/tanstack-chat-runtime";
import type { TanStackTextFinishReason } from "@/api/lib/chat/tanstack-chat-runtime";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import {
  abortControllerFromSignal,
  outputTokensWithinModelLimit,
  resolveRunModel,
  resolveTanStackTextModel,
  sentOutputCeiling,
  streamTanStackChatRun,
} from "@/api/lib/tanstack-ai-generate";
import type {
  DispatchedRequest,
  OutputTokenBudget,
} from "@/api/lib/tanstack-ai-generate";
import {
  addTokenUsage,
  tokenUsageFromTerminalChunk,
} from "@/api/lib/tanstack-ai-usage";
import { noMatter } from "@/api/lib/usage/usage-attribution";

type RunSubagentMetering = {
  safeDb: SafeDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  serviceTier: AIRequestServiceTier;
  feature: string;
  sessionId: string;
  traceId: string;
};

export type RunSubagentOptions = {
  /** The parent turn's admission; a subagent is never admitted again. */
  admission: ModelDispatchAdmission;
  organizationId: SafeId<"organization">;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  task: ModelTask;
  modelId?: string | undefined;
  /** The parent turn's effort, for a run on the parent's own model. */
  reasoningEffort?: ReasoningEffort | undefined;
  /**
   * Server-built framing and tool catalog. Sent verbatim, never anonymized,
   * like `ChatPromptParts.safePrompt` on the parent turn.
   */
  systemSafe: string;
  /**
   * Text the parent model authored (its expected-output brief). Crosses the
   * third-party boundary like message content.
   */
  systemUntrusted: string;
  messages: ChatMessage[];
  /**
   * Tenant set for the model-ingress guard. A subagent runs the parent turn's
   * tools against the same tenant, so the parent passes the same ids it
   * guarded its own dispatch with.
   */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  tools: ChatToolMap;
  abortSignal: AbortSignal;
  maxSteps: number;
  /**
   * Ends the run after the current step once it returns true (a tool that
   * hands the run back to its caller); `maxSteps` still bounds it.
   */
  stopRequested?: (() => boolean) | undefined;
  /**
   * Asked once before each further model step, from the loop strategy that
   * is the only way to a next step: anything but `allowed` ends the run after
   * the current tool results. Synchronous, so admitting a step cannot
   * interleave with a parallel run's. Absent for a run nothing meters.
   */
  nextStepAllowance?: (() => SubagentStepAllowance) | undefined;
  /**
   * Output tokens one model step may take, bounded by the resolved model's own
   * limit. Absent, each step may take what the model allows.
   */
  outputTokenBudget?: OutputTokenBudget | undefined;
  /** The caller's own hooks around each model call, for a run it accounts for
   *  itself, given what each call is sent with. */
  middleware?: ((request: DispatchedRequest) => ChatMiddleware[]) | undefined;
  delegationDepth: number;
  metering: RunSubagentMetering;
  thirdPartyBoundary: ChatThirdPartyBoundary;
  /** Optional incremental text callback invoked on streamed assistant deltas. */
  onTextUpdate?: ((text: string) => void) | undefined;
};

/** Whether the organization's usage balance covers a run's next step. */
export const SUBAGENT_STEP_ALLOWANCE = {
  allowed: "allowed",
  usageExhausted: "usage_exhausted",
} as const;

export type SubagentStepAllowance =
  (typeof SUBAGENT_STEP_ALLOWANCE)[keyof typeof SUBAGENT_STEP_ALLOWANCE];

type SubagentStepRefusal = Exclude<
  SubagentStepAllowance,
  typeof SUBAGENT_STEP_ALLOWANCE.allowed
>;

/**
 * Why a subagent run produced no usable answer. `run-error` is a provider
 * failure the run reported; the finish reasons name a final model step that
 * did not end in a complete answer; `empty` is a run that ended with no
 * assistant message at all; `usage_exhausted` is a run the balance left
 * for its batch could not admit a next step for.
 */
export const SUBAGENT_FAILURE_REASONS = [
  "content_filter",
  "empty",
  "length",
  "run-error",
  "tool_calls",
  "usage_exhausted",
] as const;

type SubagentFailureReason = (typeof SUBAGENT_FAILURE_REASONS)[number];

/**
 * `usage` is the whole run's, summed over every model step, on both branches:
 * a failed run still spent the tokens of the steps before it ended.
 * `transcript` is every message of the run, from the messages it was given
 * to its last step, deanonymized: what a later continuation starts from.
 */
export type RunSubagentResult =
  | {
      outcome: "completed";
      text: string;
      transcript: ChatMessage[];
      usage: TokenUsage | undefined;
    }
  | {
      message: string;
      outcome: "failed";
      reason: SubagentFailureReason;
      transcript: ChatMessage[];
      usage: TokenUsage | undefined;
    };

/**
 * The model-facing text for a run that ended in a provider failure. It names
 * the classified kind only, so the tool result the parent model, the client
 * and the stored message receive is drawn from a fixed set.
 */
export const subagentRunErrorMessage = (kind: AIErrorKind): string =>
  `The subagent run failed (${kind}).`;

type SubagentFinalStep =
  | { type: "answered" }
  | {
      message: string;
      reason: Extract<
        SubagentFailureReason,
        "content_filter" | "length" | "tool_calls"
      >;
      type: "incomplete";
    };

/** How the run's last model step ended decides whether its text is a result. */
const subagentFinalStep = (
  finishReason: TanStackTextFinishReason,
): SubagentFinalStep => {
  switch (finishReason) {
    // A provider that reports no reason still produced the text it streamed.
    case null:
    case "stop":
      return { type: "answered" };
    case "length":
      return {
        message:
          "The subagent's answer was cut off at the model's output limit.",
        reason: "length",
        type: "incomplete",
      };
    case "content_filter":
      return {
        message:
          "The provider's content filter withheld the subagent's answer.",
        reason: "content_filter",
        type: "incomplete",
      };
    case "tool_calls":
      return {
        message:
          "The subagent used every step on tool calls without answering.",
        reason: "tool_calls",
        type: "incomplete",
      };
    default:
      finishReason satisfies never;
      return panic(`Unhandled finish reason: ${String(finishReason)}`);
  }
};

type UIMessagePart = UIMessage["parts"][number];

type UIMessageTextPart = Extract<UIMessagePart, { type: "text" }>;

const isTextPart = (part: UIMessagePart): part is UIMessageTextPart =>
  part.type === "text";

const textFromUIMessage = (message: UIMessage): string =>
  message.parts
    .flatMap((part) => (isTextPart(part) ? [part.content] : []))
    .join("");

/**
 * The run's messages as stored: the provider saw them through the boundary,
 * the transcript keeps them as the user's own data and only the parts a chat
 * message would store, so a continuation replays what reload would show.
 */
const transcriptFromRun = (
  messages: readonly UIMessage[],
  boundary: ChatThirdPartyBoundary,
): ChatMessage[] =>
  messages.flatMap(({ id, role, parts }) => {
    const stored = parts.flatMap((part) => {
      const decision = classifyChatPartForPersistence(
        deanonymizeUnknownStringsFromBoundary(boundary, part, "lenient"),
      );
      return decision.type === "persist" ? [decision.part] : [];
    });
    return stored.length === 0 ? [] : [{ id, role, parts: stored }];
  });

const SUBAGENT_STEP_REFUSAL_MESSAGES = {
  usage_exhausted:
    "The organization's usage balance cannot cover the subagent's next step.",
} as const satisfies Record<SubagentStepRefusal, string>;

type RunOutcomeArgs = {
  answer: UIMessage | null;
  boundary: ChatThirdPartyBoundary;
  finishReason: TanStackTextFinishReason;
  runErrorKind: AIErrorKind | null;
  /** Why the balance check ended the run before its next step, if it did. */
  stepRefusal: SubagentStepRefusal | null;
  transcript: ChatMessage[];
  usage: TokenUsage | undefined;
};

/** How a run that streamed to its end ended, from its last step. */
const runOutcome = ({
  answer,
  boundary,
  finishReason,
  runErrorKind,
  stepRefusal,
  transcript,
  usage,
}: RunOutcomeArgs): RunSubagentResult => {
  if (runErrorKind !== null) {
    return {
      message: subagentRunErrorMessage(runErrorKind),
      outcome: "failed",
      reason: "run-error",
      transcript,
      usage,
    };
  }
  // The allowance is asked only for a step that follows tool calls, so a
  // refusal is what ended a run whose last step asked for more.
  if (stepRefusal !== null) {
    return {
      message: SUBAGENT_STEP_REFUSAL_MESSAGES[stepRefusal],
      outcome: "failed",
      reason: stepRefusal,
      transcript,
      usage,
    };
  }
  const finalStep = subagentFinalStep(finishReason);
  switch (finalStep.type) {
    case "incomplete":
      return {
        message: finalStep.message,
        outcome: "failed",
        reason: finalStep.reason,
        transcript,
        usage,
      };
    case "answered":
      break;
    default:
      finalStep satisfies never;
      return panic(`Unhandled final step: ${String(finalStep)}`);
  }
  if (answer === null) {
    return {
      message: "The subagent ended without producing an answer.",
      outcome: "failed",
      reason: "empty",
      transcript,
      usage,
    };
  }
  return {
    outcome: "completed",
    text: deanonymizeFromBoundary({
      boundary,
      text: textFromUIMessage(answer),
    }),
    transcript,
    usage,
  };
};

export type RunSubagentDependencies = {
  resolveModel: typeof resolveTanStackTextModel;
};

const defaultRunSubagentDependencies = {
  resolveModel: resolveTanStackTextModel,
} satisfies RunSubagentDependencies;

/**
 * Runs a nested TanStack AI `chat()` agentic tool loop to completion inside a
 * server-tool handler (e.g. a `spawn_subagents` tool) and returns its outcome:
 * the final assistant text, or why the run ended without one, plus the token
 * usage of every model step.
 *
 * This fully consumes the nested stream itself — it never re-streams chunks
 * to a client. Token usage IS metered via `createTanStackAIAnalyticsCallbacks`
 * (actionType: "subagent"), so callers must always supply `metering` or
 * subagent tokens go unaccounted for.
 *
 * Does not accept an `mcp` source: subagents get no external MCP client of
 * their own — reusing the parent's `connection: "close"` client here would
 * close it out from under the parent run.
 */
export const runSubagent = async (
  options: RunSubagentOptions,
  dependencies: RunSubagentDependencies = defaultRunSubagentDependencies,
): Promise<RunSubagentResult> => {
  const runAnalytics = createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    usageMetering: {
      actionType: "subagent",
      organizationId: options.organizationId,
      safeDb: options.metering.safeDb,
      serviceTier: options.metering.serviceTier,
      userId: options.metering.userId,
      workspaceId: options.metering.workspaceId ?? noMatter("unscoped_chat"),
    },
    feature: options.metering.feature,
    modelTask: options.task,
    orgAIConfig: options.orgAIConfig,
    modelTier: options.admission.modelTier,
    properties: {
      organization_id: options.organizationId,
      ...(options.metering.workspaceId
        ? { workspace_id: options.metering.workspaceId }
        : {}),
    },
    sessionId: options.metering.sessionId,
    traceId: options.metering.traceId,
  });
  // The run's request opens before its model resolves, so a model that fails
  // to resolve still ends it.
  const model = await resolveRunModel({
    abortSignal: undefined,
    analytics: runAnalytics,
    generation: undefined,
    resolve: async () =>
      await dependencies.resolveModel({
        userId: options.admission.userId,
        dataClass: "customer",
        managedAIResidency: options.managedAIResidency,
        modelId: options.modelId,
        organizationId: options.organizationId,
        admission: options.admission,
        orgAIConfig: options.orgAIConfig,
        reasoningEffort: options.reasoningEffort,
        task: options.task,
      }),
  });

  const abortController = abortControllerFromSignal(
    AbortSignal.any([options.abortSignal, options.admission.signal]),
  );

  // Bound to the resolved model: a parent may run a subagent on another
  // model than the task's default, and metering must rate the model that
  // served the run.
  const analytics = runAnalytics.forModel(model);

  const boundaryTools = prepareToolsForThirdParty({
    boundary: options.thirdPartyBoundary,
    tools: options.tools,
  });
  const modelTools = guardModelToolSchemas({
    tools: chatToolMapToArray(boundaryTools),
    workspaceIds: options.tenantWorkspaceIds,
  });

  // Subagent calls have no caller-supplied cache scope key, so prompt caching
  // is left disabled here rather than guessing at a scope.
  const caching = resolveCaching({
    promptCachingEnabled: false,
    task: options.task,
    scopeKey: null,
  });

  reserveThirdPartyBoundarySourcePlaceholders({
    boundary: options.thirdPartyBoundary,
    messages: options.messages,
    texts: [options.systemSafe, options.systemUntrusted],
  });

  // Same split as `streamChat`: only the parent model's brief is anonymized.
  // The safe half carries the code-mode catalog's function signatures, which
  // an anonymizing boundary would rewrite into names no tool answers to.
  const preparedUntrusted = await prepareTextForThirdParty({
    boundary: options.thirdPartyBoundary,
    text: options.systemUntrusted,
  });
  if (Result.isError(preparedUntrusted)) {
    throw preparedUntrusted.error;
  }
  const system =
    preparedUntrusted.value.length > 0
      ? `${options.systemSafe}\n\n${preparedUntrusted.value}`
      : options.systemSafe;

  const preparedMessages = await prepareMessagesForThirdParty({
    boundary: options.thirdPartyBoundary,
    messages: options.messages,
    tools: options.tools,
  });
  if (Result.isError(preparedMessages)) {
    throw preparedMessages.error;
  }

  const { processor, message: finalMessage } = createStreamMessageCapture({
    initialMessages: preparedMessages.value,
    capture: (message) => message,
  });

  // Same seam as `streamChat`: nothing reaches the provider that has not been
  // through the guard. The subagent's system prompt interpolates the parent
  // model's own tool input (the expected-output brief), so it is redacted and
  // reported rather than fail-closed.
  const guardedSystem = redactModelSystemPrompt({
    system,
    workspaceIds: options.tenantWorkspaceIds,
  });
  // A continued run replays its stored transcript. Only the provider's copy
  // changes: the run stores its messages as they are.
  const guardedMessages = guardModelMessages({
    messages: [...withoutTaggedReadings(preparedMessages.value)],
    workspaceIds: options.tenantWorkspaceIds,
  });

  const stepBudget = maxIterations(options.maxSteps);
  let stepRefusal: SubagentStepRefusal | null = null;
  const { middleware, outputTokenBudget } = options;
  const requestOptions = chatRequestOptions({
    caching,
    maxOutputTokens:
      outputTokenBudget === undefined
        ? undefined
        : outputTokensWithinModelLimit(model, outputTokenBudget),
    model,
    modelTools,
    serviceTier: options.metering.serviceTier,
    system: guardedSystem,
    temperature: getTemperatureForTask(options.task),
  });
  const outputCeiling = sentOutputCeiling(model, requestOptions.modelOptions);
  const stream = streamTanStackChatRun({
    threadId: Bun.randomUUIDv7(),
    userId: options.admission.userId,
    admission: options.admission,
    model,
    adapter: model.adapter,
    messages: guardedMessages,
    agentLoopStrategy: (state) => {
      if (
        options.stopRequested?.() === true ||
        stepRefusal !== null ||
        !stepBudget(state)
      ) {
        return false;
      }
      // Without tool calls in the last step no further step runs, so there
      // is nothing to admit.
      if (
        state.lastTurnToolCallCount === 0 ||
        options.nextStepAllowance === undefined
      ) {
        return true;
      }
      const allowance = options.nextStepAllowance();
      if (allowance === SUBAGENT_STEP_ALLOWANCE.allowed) {
        return true;
      }
      stepRefusal = allowance;
      return false;
    },
    abortController,
    ...requestOptions,
    analytics,
    ...(middleware && { middleware: middleware({ outputCeiling }) }),
    context: { delegationDepth: options.delegationDepth },
  });

  // One RUN_FINISHED per model step: a tool round trip is its own provider
  // call, so the run's usage is the sum and its outcome is the last step's.
  let usage: TokenUsage | undefined;
  let finishReason: TanStackTextFinishReason = null;
  let runErrorKind: AIErrorKind | null = null;
  let streamedMessageId: string | null = null;
  let streamedText = "";
  for await (const chunk of stream) {
    if (chunk.type === EventType.RUN_FINISHED) {
      usage = addTokenUsage(usage, tokenUsageFromTerminalChunk(chunk));
      finishReason = finishReasonOf(chunk);
    }
    if (chunk.type === EventType.RUN_ERROR) {
      usage = addTokenUsage(usage, tokenUsageFromTerminalChunk(chunk));
      runErrorKind = chunk.code;
    }
    if (
      options.onTextUpdate !== undefined &&
      chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
      chunk.delta.length > 0
    ) {
      if (chunk.messageId !== streamedMessageId) {
        streamedMessageId = chunk.messageId;
        streamedText = chunk.delta;
      } else {
        streamedText += chunk.delta;
      }
      options.onTextUpdate(
        deanonymizeFromBoundary({
          boundary: options.thirdPartyBoundary,
          text: streamedText,
        }),
      );
    }
    processor.processChunk(chunk);
  }

  if (abortController.signal.aborted) {
    const abortError = new Error("Subagent run was aborted.");
    abortError.name = "AbortError";
    throw abortError;
  }

  return runOutcome({
    answer: finalMessage(),
    boundary: options.thirdPartyBoundary,
    finishReason,
    runErrorKind,
    stepRefusal,
    transcript: transcriptFromRun(
      processor.getMessages(),
      options.thirdPartyBoundary,
    ),
    usage,
  });
};
