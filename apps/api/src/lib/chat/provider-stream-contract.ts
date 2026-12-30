import { EventType } from "@tanstack/ai";
import type { AnyTextAdapter, ModelMessage, StreamChunk } from "@tanstack/ai";
import {
  toRunErrorPayload,
  toRunErrorRawEvent,
} from "@tanstack/ai/adapter-internals";
import { panic, Result } from "better-result";

import { withModelPlaceholdersOmitted } from "@stll/agent-input";
import type {
  OrganizationAIProvider,
  ReasoningProvenance,
  TanStackAIProvider,
  TanStackDeploymentAIProvider,
} from "@stll/ai-catalog";
import { TOOL_CALL_STEP_METADATA_KEY } from "@stll/api-contract/chat-tool-call-step";
import { Temporal } from "@stll/time";

import { arrayOrEmpty } from "@/api/lib/array";
import {
  buildClosedTranscript,
  continuationThinkingFor,
  createTurnReasoningDropEmitter,
} from "@/api/lib/chat/closed-transcript";
import type {
  ClosedTranscript,
  ContinuationThinking,
  TranscriptTarget,
} from "@/api/lib/chat/closed-transcript";
import {
  requestedOutputCeiling,
  spentOutputCeiling,
} from "@/api/lib/chat/output-ceiling";
import {
  endsWithoutStopReason,
  recordedStopReasonOf,
  refuseTurnPausingRequest,
  unfinishedStopMessage,
  UNRECOGNIZED_STOP_REASON,
  withDecidedStopReasons,
  withoutStopReasonMark,
} from "@/api/lib/chat/provider-stop-reasons";
import type { StopReasonSource } from "@/api/lib/chat/provider-stop-reasons";
import { reasoningProvenanceForSignature } from "@/api/lib/chat/reasoning-provenance";
import { withUniqueToolCallIds } from "@/api/lib/chat/unique-tool-call-ids";
import type { ToolCallIdLedger } from "@/api/lib/chat/unique-tool-call-ids";
import { isRecord } from "@/api/lib/type-guards";

// One owner for what every provider adapter's stream promises the rest of
// the service: it ends in exactly one terminal event (`RUN_FINISHED` or
// `RUN_ERROR`), last, and never by throwing. Adapters differ at the edges:
// some end a stream that stopped early with no event at all, some throw after
// their `RUN_ERROR`, some throw instead of reporting. Every adapter the model
// factory builds goes through here, so a reader never meets those edges.

/** The code of the run error a stream that ended early reports. */
export const INCOMPLETE_STREAM_CODE = "stream_incomplete";

const isTerminal = (chunk: StreamChunk): boolean =>
  chunk.type === EventType.RUN_FINISHED || chunk.type === EventType.RUN_ERROR;

export const runError = (
  model: string,
  error: { code?: string | undefined; message: string },
  rawEvent?: unknown,
): StreamChunk => ({
  type: EventType.RUN_ERROR,
  model,
  timestamp: Temporal.Now.instant().epochMilliseconds,
  message: error.message,
  ...(error.code === undefined ? {} : { code: error.code }),
  ...(rawEvent === undefined ? {} : { rawEvent }),
  error: {
    message: error.message,
    ...(error.code === undefined ? {} : { code: error.code }),
  },
});

type RunErrorChunk = Extract<StreamChunk, { type: EventType.RUN_ERROR }>;
type RunFinishedChunk = Extract<StreamChunk, { type: EventType.RUN_FINISHED }>;

/**
 * The run error code of a response the model stopped writing because it
 * reached the output ceiling the request set (Anthropic, Gemini).
 */
export const TRUNCATED_AT_OUTPUT_CEILING_CODE = "max_tokens";
/**
 * OpenAI's Responses adapter reports a response that ended incomplete with
 * this code, and the reason it ended as the message.
 */
const INCOMPLETE_RESPONSE_CODE = "incomplete";
const OUTPUT_CEILING_REASON = "max_output_tokens";

// These upstream variants use string-literal discriminants rather than
// EventType members. Named, checked literals keep Oxlint's exhaustiveness
// analysis aligned with the SDK union.
const ACTIVITY_SNAPSHOT_STREAM_CHUNK_TYPE =
  "ACTIVITY_SNAPSHOT" satisfies StreamChunk["type"];
const ACTIVITY_DELTA_STREAM_CHUNK_TYPE =
  "ACTIVITY_DELTA" satisfies StreamChunk["type"];
const CUSTOM_STREAM_CHUNK_TYPE = "CUSTOM" satisfies StreamChunk["type"];
const TOOL_CALL_END_STREAM_CHUNK_TYPE =
  "TOOL_CALL_END" satisfies StreamChunk["type"];
const TOOL_CALL_START_STREAM_CHUNK_TYPE =
  "TOOL_CALL_START" satisfies StreamChunk["type"];

/**
 * Whether a run error's `code` and `message` say the response stopped at the
 * output ceiling. Read from the fields, so the same verdict holds for the
 * stream event and for the `Error` the structured-output engine rebuilds from
 * it (which keeps both).
 */
export const isOutputCeilingStopReport = ({
  code,
  message,
}: {
  code?: unknown;
  message?: unknown;
}): boolean =>
  code === TRUNCATED_AT_OUTPUT_CEILING_CODE ||
  (code === INCOMPLETE_RESPONSE_CODE && message === OUTPUT_CEILING_REASON);

const isOutputCeilingStop = (chunk: RunErrorChunk): boolean =>
  isOutputCeilingStopReport(chunk);

/**
 * The adapters' own run errors for a stream that ended with no finish
 * reason (`missing-finish-reason.test.ts` drives every real adapter to its
 * own). The OpenRouter adapter's error for an `error` finish shares the code,
 * so the message tells the two apart.
 */
const NO_FINISH_REPORTS = [
  {
    code: "incomplete-stream",
    message:
      "openrouter.chatStream ended before the provider sent a finish reason",
  },
  {
    code: "incomplete-stream",
    message: "Mistral stream ended before a finish reason",
  },
  { code: INCOMPLETE_STREAM_CODE, message: unfinishedStopMessage(null) },
] as const;

/**
 * Whether a run error says only that no stop reason arrived: the one failed
 * ending usage may overrule. A failure the provider named (an error finish,
 * a server error, a reason it does not document) stays a failure, whatever
 * it spent.
 */
const reportsNoStopReason = (chunk: RunErrorChunk): boolean =>
  NO_FINISH_REPORTS.some(
    ({ code, message }) => chunk.code === code && chunk.message === message,
  );

type RunFinishReason = RunFinishedChunk["finishReason"];

/**
 * Whether a finish keeps its own reading when the response also spent its
 * output ceiling. A finish the provider named stands: a clean stop says the
 * answer ended, a tool call is a turn the engine continues, and a filtered
 * response is the provider's decision about the content, which spent usage
 * cannot overrule. Only a finish that says nothing about where the answer
 * ended (none reported, or a reason no table lists, either of which may also
 * finish as `stop`) is read as the ceiling that cut it.
 */
const finishStandsAgainstCeiling = (chunk: RunFinishedChunk): boolean => {
  const reason: RunFinishReason = chunk.finishReason;
  switch (reason) {
    case "stop":
      return (
        !endsWithoutStopReason(chunk) &&
        recordedStopReasonOf(chunk) !== UNRECOGNIZED_STOP_REASON
      );
    case "tool_calls":
    case "length":
    case "content_filter":
      return true;
    case null:
    case undefined:
      return false;
    default:
      reason satisfies never;
      return panic(`Unhandled finish reason: ${String(reason)}`);
  }
};

/**
 * `chunks` without a throw that follows its own `RUN_ERROR` (Mistral ends a
 * failed stream with both): the event already said how the run ended, and
 * the pass that reads it may be holding it.
 *
 * @yields Every chunk of `chunks`.
 */
async function* withoutThrowAfterRunError(
  chunks: AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  const iterator = chunks[Symbol.asyncIterator]();
  let reported = false;
  try {
    while (!reported) {
      const step = await iterator.next();
      if (step.done === true) {
        return;
      }
      yield step.value;
      reported = step.value.type === EventType.RUN_ERROR;
    }
    for (;;) {
      const step = await Result.tryPromise(async () => await iterator.next());
      if (Result.isError(step) || step.value.done === true) {
        return;
      }
      yield step.value.value;
    }
  } finally {
    await iterator.return?.();
  }
}

/**
 * A response cut off at the output ceiling, read as a `length` finish.
 *
 * Several adapters report that stop as a `RUN_ERROR` by design, where they
 * report every other one as a `RUN_FINISHED`. The engine, middleware and
 * caller must agree that the run reached the ceiling rather than recording a
 * failure while keeping its partial text, so the stop is read as `length`
 * before anything else sees it. The adapters' own events are left as they
 * are: the pass keys on the event, not on who reported it, so an adapter that
 * already ends a ceiling stop with `RUN_FINISHED` passes through untouched.
 *
 * The finish is held until the stream ends. An adapter that reports the stop
 * and then finishes anyway (Gemini) has its closing events pass in order, and
 * its trailing `RUN_FINISHED` gives the finish the usage the stop lacked.
 *
 * Given the request's `ceiling`, the usage a terminal event reports is
 * evidence too: a response that spent the whole ceiling and whose finish
 * says nothing about where it ended (no reason, or one no table lists) was
 * cut by it. A finish the provider named (a clean `stop`, a tool call, a
 * filtered response) keeps its own reading.
 *
 * @yields Every chunk of the run, with a ceiling stop read as `length`.
 */
export const readOutputCeilingStopAsLength = async function* (
  chunks: AsyncIterable<StreamChunk>,
  { ceiling }: { ceiling?: number | undefined } = {},
): AsyncIterable<StreamChunk> {
  let runIdentity: { runId: string; threadId: string } | undefined;
  let held: RunFinishedChunk | undefined;
  for await (const chunk of withoutThrowAfterRunError(chunks)) {
    switch (chunk.type) {
      case EventType.RUN_STARTED: {
        runIdentity = { runId: chunk.runId, threadId: chunk.threadId };
        break;
      }
      case EventType.RUN_ERROR: {
        if (
          held !== undefined ||
          runIdentity === undefined ||
          !(
            isOutputCeilingStop(chunk) ||
            (reportsNoStopReason(chunk) && spentOutputCeiling(chunk, ceiling))
          )
        ) {
          break;
        }
        held = {
          type: EventType.RUN_FINISHED,
          finishReason: "length",
          runId: runIdentity.runId,
          threadId: runIdentity.threadId,
          ...(chunk.metadata === undefined ? {} : { metadata: chunk.metadata }),
          ...(chunk.model === undefined ? {} : { model: chunk.model }),
          ...(chunk.timestamp === undefined
            ? {}
            : { timestamp: chunk.timestamp }),
          ...(chunk.usage === undefined ? {} : { usage: chunk.usage }),
        };
        continue;
      }
      case EventType.RUN_FINISHED: {
        if (held === undefined) {
          const finish = withoutStopReasonMark(chunk);
          yield !finishStandsAgainstCeiling(chunk) &&
          spentOutputCeiling(chunk, ceiling)
            ? { ...finish, finishReason: "length" }
            : finish;
          continue;
        }
        if (held.usage === undefined && chunk.usage !== undefined) {
          held = { ...held, usage: chunk.usage };
        }
        continue;
      }
      case ACTIVITY_SNAPSHOT_STREAM_CHUNK_TYPE:
      case ACTIVITY_DELTA_STREAM_CHUNK_TYPE: {
        // Activity is browser-visible turn data, even while the terminal
        // output-ceiling report is held until the provider stops.
        yield chunk;
        continue;
      }
      case EventType.TEXT_MESSAGE_START:
      case EventType.TEXT_MESSAGE_CONTENT:
      case EventType.TEXT_MESSAGE_END:
      case TOOL_CALL_START_STREAM_CHUNK_TYPE:
      case EventType.TOOL_CALL_ARGS:
      case TOOL_CALL_END_STREAM_CHUNK_TYPE:
      case EventType.TOOL_CALL_RESULT:
      case EventType.STEP_STARTED:
      case EventType.STEP_FINISHED:
      case EventType.MESSAGES_SNAPSHOT:
      case EventType.STATE_SNAPSHOT:
      case EventType.STATE_DELTA:
      case CUSTOM_STREAM_CHUNK_TYPE:
      case EventType.REASONING_START:
      case EventType.REASONING_MESSAGE_START:
      case EventType.REASONING_MESSAGE_CONTENT:
      case EventType.REASONING_MESSAGE_END:
      case EventType.REASONING_END:
      case EventType.REASONING_ENCRYPTED_VALUE:
      case EventType.REASONING_MESSAGE_CHUNK:
      case EventType.TEXT_MESSAGE_CHUNK:
      case EventType.TOOL_CALL_CHUNK:
      case EventType.RAW:
      case EventType.SUBAGENT_STARTED:
      case EventType.SUBAGENT_FINISHED:
      case EventType.SUBAGENT_ERROR: {
        break;
      }
      default: {
        chunk satisfies never;
        panic(`Unhandled chunk: ${String(chunk)}`);
      }
    }
    yield chunk;
  }
  if (held !== undefined) {
    yield held;
  }
};

type ChatStreamOptions = Parameters<AnyTextAdapter["chatStream"]>[0];

// A run is named by the id its request gives it: some adapters name every
// request on their own, and a reader pairs a run's start, its end and what it
// waits for by that id. A failure may name no run, and then ends the stream
// whole, so it is left as it is.
async function* withRequestedRunId(
  chunks: AsyncIterable<StreamChunk>,
  { runId }: ChatStreamOptions,
): AsyncIterable<StreamChunk> {
  for await (const chunk of chunks) {
    const namesRun =
      chunk.type === EventType.RUN_STARTED ||
      chunk.type === EventType.RUN_FINISHED ||
      (chunk.type === EventType.RUN_ERROR && chunk.runId !== undefined);
    yield runId !== undefined && namesRun ? { ...chunk, runId } : chunk;
  }
}

// Each tool call's input as its tool declares it. A strict provider spells an
// optional field it is not setting as `null`, some routes fill an optional
// string with "", and a model on any provider may write either; where the
// field's own schema refuses the placeholder, it reads as omitted, so the
// input checked, stored and shown is the declared shape on every provider.
async function* withDeclaredToolInput(
  chunks: AsyncIterable<StreamChunk>,
  options: ChatStreamOptions,
): AsyncIterable<StreamChunk> {
  const schemas = new Map<string, unknown>();
  for (const tool of arrayOrEmpty(options.tools)) {
    const toolName: unknown = tool.name;
    if (typeof toolName === "string") {
      schemas.set(toolName, tool.inputSchema);
    }
  }
  const names = new Map<string, string>();
  /** The argument text each call streamed, for an end that carries none. */
  const argumentText = new Map<string, string>();
  for await (const chunk of chunks) {
    if (chunk.type === EventType.TOOL_CALL_START) {
      names.set(chunk.toolCallId, chunk.toolCallName);
    }
    if (chunk.type === EventType.TOOL_CALL_ARGS) {
      argumentText.set(
        chunk.toolCallId,
        (argumentText.get(chunk.toolCallId) ?? "") + chunk.delta,
      );
    }
    if (chunk.type !== EventType.TOOL_CALL_END) {
      yield chunk;
      continue;
    }
    // `input` is optional on the event, and some adapters (Bedrock) end a
    // call without parsing what it streamed.
    const input =
      chunk.input ?? parsedArguments(argumentText.get(chunk.toolCallId));
    argumentText.delete(chunk.toolCallId);
    if (input === undefined) {
      yield chunk;
      continue;
    }
    const endName: unknown = Reflect.get(chunk, "toolCallName");
    const name =
      typeof endName === "string" ? endName : names.get(chunk.toolCallId);
    const schema = name === undefined ? undefined : schemas.get(name);
    yield {
      ...chunk,
      input:
        schema === undefined
          ? input
          : withModelPlaceholdersOmitted(schema, input),
    };
  }
}

/** Streamed argument text as the object it spells, if it spells one. */
const parsedArguments = (text: string | undefined): unknown => {
  if (text === undefined || text.trim() === "") {
    return undefined;
  }
  const parsed = Result.try((): unknown => JSON.parse(text));
  return Result.isOk(parsed) &&
    typeof parsed.value === "object" &&
    parsed.value !== null
    ? parsed.value
    : undefined;
};

/**
 * Every tool call of one response stamped with the response's step: the id of
 * its first call, which the thread holds once. The engine keeps a call's
 * metadata on the call it records, and so do the page and persistence, so
 * the step reads the same live, stored and reloaded. Adapters read only the
 * metadata keys they own, so the key never reaches a provider's wire.
 *
 * @yields Each chunk of `chunks`, every call start naming its step.
 */
async function* withToolCallSteps(
  chunks: AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  let step: string | undefined;
  for await (const chunk of chunks) {
    if (chunk.type !== EventType.TOOL_CALL_START) {
      yield chunk;
      continue;
    }
    step ??= chunk.toolCallId;
    yield {
      ...chunk,
      metadata: { ...chunk.metadata, [TOOL_CALL_STEP_METADATA_KEY]: step },
    };
  }
}

async function* withOneTerminalEvent(
  chunks: AsyncIterable<StreamChunk>,
  options: ChatStreamOptions,
): AsyncIterable<StreamChunk> {
  const signal = options.request?.signal ?? undefined;
  const iterator = chunks[Symbol.asyncIterator]();
  let ended = false;
  // Set once the adapter's stream has finished on its own, by ending or by
  // throwing; any other exit (the reader stopped early) closes it here.
  let settled = false;
  try {
    for (;;) {
      const step = await Result.tryPromise(async () => await iterator.next());
      if (Result.isError(step)) {
        settled = true;
        // A throw after the run ended, or once it was cancelled, adds nothing.
        const error = step.error.cause;
        if (!ended && signal?.aborted !== true) {
          yield runError(
            options.model,
            toRunErrorPayload(error, "The provider stream failed"),
            toRunErrorRawEvent(error),
          );
        }
        return;
      }
      if (step.value.done === true) {
        settled = true;
        break;
      }
      // Nothing follows the terminal event; the rest is still read, so the
      // adapter finishes its own stream.
      if (!ended) {
        yield step.value.value;
        ended = isTerminal(step.value.value);
      }
    }
  } finally {
    if (!settled) {
      const closed = await Result.tryPromise(
        async () => await iterator.return?.(),
      );
      // Best effort: the reader already stopped and the run has its outcome,
      // so a close that fails has no one left to tell.
      closed.match({ err: () => undefined, ok: () => undefined });
    }
  }
  // A cancelled run ends where the cancel left it; any other run that stops
  // before its terminal event did not finish.
  if (!ended && signal?.aborted !== true) {
    yield runError(options.model, {
      code: INCOMPLETE_STREAM_CODE,
      message: "The provider stream ended before the response finished.",
    });
  }
}

/**
 * Who decides a contracted adapter's stream: a catalog provider, whose
 * adapter speaks its own API and whose requested ids are catalog ids, or a
 * deployment. A deployment's adapter speaks `wire`'s API (its output ceiling
 * option and transcript rules apply) and ends with `stopReasons`' stop
 * reasons, while its reasoning stays the deployment provider's and its
 * reasoning capabilities are its underlying catalog model's, when stella
 * knows it.
 */
export type StreamContractTarget =
  | TanStackAIProvider
  | {
      provider: TanStackDeploymentAIProvider;
      wire: TanStackAIProvider;
      stopReasons: StopReasonSource;
      catalogModelId: string | undefined;
    };

/** The catalog provider whose API the target's adapter speaks. */
const wireOf = (target: StreamContractTarget): TanStackAIProvider =>
  typeof target === "string" ? target : target.wire;

/** The request a contracted adapter closes its transcript for. */
const transcriptTargetOf = (
  target: StreamContractTarget,
  requested: string,
): TranscriptTarget =>
  typeof target === "string"
    ? { provider: target, modelId: requested }
    : {
        provider: target.provider,
        wire: target.wire,
        reasoningModelId: target.catalogModelId,
      };

/** Whose stop reasons end the target's stream. */
const stopReasonsOf = (target: StreamContractTarget): StopReasonSource =>
  typeof target === "string" ? target : target.stopReasons;

/** Who owns the reasoning a target's adapter produces. */
const providerOf = (target: StreamContractTarget): OrganizationAIProvider =>
  typeof target === "string" ? target : target.provider;

type StreamContract = {
  /** The adapter the contract wraps, never itself contracted. */
  adapter: AnyTextAdapter;
  /** The run's tool call ids; absent outside a chat run. */
  ledger: ToolCallIdLedger | undefined;
  target: StreamContractTarget | undefined;
  reasoning: Map<string, ReasoningProvenance>;
};

/** What each contracted adapter wraps, so a run can bind its ledger to the
 *  same contract instead of stacking a second one. */
const streamContracts = new WeakMap<AnyTextAdapter, StreamContract>();

type ClosedProviderRequest = Omit<ChatStreamOptions, "messages"> & {
  messages: ClosedTranscript;
};

const dispatchClosedRequest = (
  adapter: AnyTextAdapter,
  options: ClosedProviderRequest,
) => adapter.chatStream(options);

type ClosedStructuredRequest = Omit<
  Parameters<AnyTextAdapter["structuredOutput"]>[0],
  "chatOptions"
> & {
  chatOptions: ClosedProviderRequest;
};

const dispatchClosedStructuredRequest = async (
  adapter: AnyTextAdapter,
  options: ClosedStructuredRequest,
) => adapter.structuredOutput(options);

type ClosedStructuredStreamOptions = {
  adapter: AnyTextAdapter;
  stream: NonNullable<AnyTextAdapter["structuredOutputStream"]>;
  options: ClosedStructuredRequest;
};
const dispatchClosedStructuredStream = ({
  adapter,
  stream,
  options,
}: ClosedStructuredStreamOptions) => stream.call(adapter, options);

type ProducedReasoningOptions = {
  chunks: AsyncIterable<StreamChunk>;
  provider: OrganizationAIProvider;
  modelId: string;
  reasoning: Map<string, ReasoningProvenance>;
};

// Only provider output may establish the origin of reasoning created inside
// the SDK's tool loop. Historical signatures never populate this run ledger.
async function* withProducedReasoning({
  chunks,
  provider,
  modelId,
  reasoning,
}: ProducedReasoningOptions): AsyncIterable<StreamChunk> {
  for await (const chunk of chunks) {
    const signatures: unknown[] = [];
    if (chunk.type === EventType.STEP_FINISHED) {
      signatures.push(Reflect.get(chunk, "signature"));
    }
    if (chunk.type === EventType.REASONING_ENCRYPTED_VALUE) {
      signatures.push(chunk.encryptedValue);
    }
    if (
      chunk.type === EventType.TOOL_CALL_START ||
      chunk.type === "TOOL_CALL_END"
    ) {
      signatures.push(chunk.metadata?.["thoughtSignature"]);
    }
    for (const signature of signatures) {
      if (typeof signature !== "string" || signature === "") {
        continue;
      }
      const provenance = reasoningProvenanceForSignature({
        provider,
        modelId,
        signature,
      });
      if (provenance !== undefined) {
        reasoning.set(signature, provenance);
      }
    }
    yield chunk;
  }
}

/** Whether provider options ask an Anthropic model to think. */
const requestsThinking = (modelOptions: unknown): boolean => {
  if (!isRecord(modelOptions)) {
    return false;
  }
  const thinking = modelOptions["thinking"];
  return isRecord(thinking) && thinking["type"] !== "disabled";
};

const withContinuationThinking = (
  options: ClosedProviderRequest,
  thinking: ContinuationThinking,
): ClosedProviderRequest =>
  thinking === null
    ? options
    : {
        ...options,
        modelOptions: {
          ...(isRecord(options.modelOptions) ? options.modelOptions : {}),
          thinking,
        },
      };

const contracted = (contract: StreamContract): AnyTextAdapter => {
  const { adapter, ledger, target, reasoning } = contract;
  const wire = target === undefined ? undefined : wireOf(target);
  const onReasoningDropped = createTurnReasoningDropEmitter();
  const decided = (chunks: AsyncIterable<StreamChunk>) =>
    target === undefined
      ? chunks
      : withDecidedStopReasons(chunks, {
          provider: stopReasonsOf(target),
          unfinishedCode: INCOMPLETE_STREAM_CODE,
        });
  const closeMessages = (
    requested: Pick<ChatStreamOptions, "messages" | "model">,
    activeReasoning: Map<string, ReasoningProvenance>,
  ): ClosedTranscript | undefined =>
    target === undefined
      ? undefined
      : buildClosedTranscript({
          messages: requested.messages.map((message): ModelMessage => ({
            ...message,
            ...(message.thinking === undefined
              ? {}
              : {
                  thinking: message.thinking.map((item) => {
                    const provenance =
                      item.signature === undefined
                        ? undefined
                        : activeReasoning.get(item.signature);
                    return provenance === undefined
                      ? item
                      : { ...item, provenance };
                  }),
                }),
            ...(message.toolCalls === undefined
              ? {}
              : {
                  toolCalls: message.toolCalls.map((call) => {
                    const signature: unknown = isRecord(call.metadata)
                      ? call.metadata["thoughtSignature"]
                      : undefined;
                    const provenance =
                      typeof signature === "string"
                        ? activeReasoning.get(signature)
                        : undefined;
                    return provenance === undefined || !isRecord(call.metadata)
                      ? call
                      : {
                          ...call,
                          metadata: {
                            ...call.metadata,
                            reasoningProvenance: provenance,
                          },
                        };
                  }),
                }),
          })),
          target: transcriptTargetOf(target, requested.model),
          onReasoningDropped,
        });
  // Every request path closes its transcript here, so none can send a
  // continuation whose thinking options the closed transcript cannot honour.
  const closeRequest = (
    requested: ChatStreamOptions,
  ): ClosedProviderRequest | undefined => {
    const closed = closeMessages(requested, reasoning);
    if (closed === undefined || target === undefined) {
      return undefined;
    }
    return withContinuationThinking(
      { ...requested, messages: closed },
      continuationThinkingFor({
        transcript: closed,
        target: transcriptTargetOf(target, requested.model),
        thinkingRequested: requestsThinking(requested.modelOptions),
        onReasoningDropped,
      }),
    );
  };
  const chatStream: AnyTextAdapter["chatStream"] = (requested) => {
    const closedRequest = closeRequest(requested);
    const options = closedRequest ?? requested;
    refuseTurnPausingRequest(wire, options);
    const dispatched =
      closedRequest === undefined
        ? adapter.chatStream(requested)
        : dispatchClosedRequest(adapter, closedRequest);
    const produced =
      target === undefined
        ? dispatched
        : withProducedReasoning({
            chunks: dispatched,
            provider: providerOf(target),
            modelId: requested.model,
            reasoning,
          });
    return withOneTerminalEvent(
      withDeclaredToolInput(
        readOutputCeilingStopAsLength(
          decided(
            withToolCallSteps(
              withUniqueToolCallIds(withRequestedRunId(produced, options), {
                ledger,
                messages: options.messages,
              }),
            ),
          ),
          {
            ceiling:
              wire === undefined
                ? undefined
                : requestedOutputCeiling(wire, options.modelOptions),
          },
        ),
        options,
      ),
      options,
    );
  };
  const structuredOutput: AnyTextAdapter["structuredOutput"] = async (
    requested,
  ) => {
    const closedRequest = closeRequest(requested.chatOptions);
    return closedRequest === undefined
      ? adapter.structuredOutput(requested)
      : dispatchClosedStructuredRequest(adapter, {
          ...requested,
          chatOptions: closedRequest,
        });
  };
  const rawStructuredStream = adapter.structuredOutputStream;
  const structuredOutputStream: AnyTextAdapter["structuredOutputStream"] =
    rawStructuredStream === undefined
      ? undefined
      : (requested) => {
          const closedRequest = closeRequest(requested.chatOptions);
          return closedRequest === undefined
            ? rawStructuredStream.call(adapter, requested)
            : dispatchClosedStructuredStream({
                adapter,
                stream: rawStructuredStream,
                options: { ...requested, chatOptions: closedRequest },
              });
        };
  const proxy = new Proxy(adapter, {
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
  streamContracts.set(proxy, contract);
  return proxy;
};

/**
 * `adapter` with its chat stream held to the contract above. Every other
 * member is the adapter's own, its methods bound to it, so class state
 * (private fields included) keeps working. `target` names the provider whose
 * table decides the adapter's stop reasons (`provider-stop-reasons.ts`); an
 * adapter that reports none (a mock) passes its terminal event through. A
 * request whose turn could pause, which no run can continue yet, is refused
 * before it is sent (`refuseTurnPausingRequest`), and reasoning another
 * provider signed is left out of it (`provider-bound-reasoning.ts`).
 *
 * The contract holds an adapter once: two layers would each rename a reused
 * tool call id on their own.
 */
export const withProviderStreamContract = (
  adapter: AnyTextAdapter,
  target?: StreamContractTarget,
): AnyTextAdapter => {
  if (streamContracts.has(adapter)) {
    panic("The adapter is already held to the provider stream contract");
  }
  return contracted({
    adapter,
    ledger: undefined,
    target,
    reasoning: new Map(),
  });
};

/**
 * `adapter`, which the stream contract already holds, for one run of a
 * thread: every request of the run keeps its tool call ids clear of `ledger`
 * (`unique-tool-call-ids.ts`). The ledger lives in the contract, not in the
 * request, so it cannot reach a provider.
 */
export const withRunToolCallIds = (
  adapter: AnyTextAdapter,
  ledger: ToolCallIdLedger,
): AnyTextAdapter => {
  const contract = streamContracts.get(adapter);
  if (contract === undefined) {
    panic("A run's adapter must be held to the provider stream contract");
  }
  return contracted({
    adapter: contract.adapter,
    ledger,
    target: contract.target,
    reasoning: new Map(),
  });
};
