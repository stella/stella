import { panic, Result } from "better-result";
import * as v from "valibot";

import type { AIErrorKind } from "@stll/api-contract/ai-errors";
import { ASK_USER_TOOL_NAME } from "@stll/api-contract/chat";
import {
  CHAT_COMMAND_CONFIRMATION_MS,
  CHAT_COMMAND_ID_HEADER,
  CHAT_COMMAND_MAX_RETRIES,
  chatRequestEndOf,
  chatRequestOutcomeOf,
} from "@stll/api-contract/chat-command";
import type {
  ChatRequestOutcome,
  ChatUndelivered,
} from "@stll/api-contract/chat-command";
import { answeredChatCalls } from "@stll/api-contract/chat-command-ledger";
import type {
  ChatCommandLedger,
  ChatCommandTry,
} from "@stll/api-contract/chat-command-ledger";
import type { ChatContextNotice } from "@stll/api-contract/chat-context-notice";
import {
  CHAT_LOCAL_RUN_NOTICES_METADATA_KEY,
  type ChatLocalRunNotice,
  chatLocalRunNoticesOf,
  isChatLocalRunSilent,
} from "@stll/api-contract/chat-local-run-notice";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  type ChatLocalRunRequest,
  type ChatLocalRunRequestAnswer,
  type ChatLocalRunRequestAnswerOutcome,
  chatLocalRunRequestAnswerOutcomeSchema,
  chatLocalRunRequestsOf,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY,
  chatLocalRunParentCallId,
} from "@stll/api-contract/chat-local-run-tool";
import {
  CHAT_LOCAL_RUN_STEER_EVENT,
  type ChatCloudRunTarget,
  chatLocalRunFailedHarnessOf,
  type ChatLocalRunHarness,
  chatLocalRunSteerEventSchema,
  type ChatLocalRunSteerOutcome,
  chatLocalRunSteerOutcomeSchema,
  type ChatLocalRunSteerRequest,
  type ChatLocalRunSteerSource,
  type ChatRunPlace,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING_EVENT,
  chatTurnSteeringEventSchema,
} from "@stll/api-contract/chat-send-intent";
import { CHAT_THREAD_EXPECTATION } from "@stll/api-contract/chat-thread-state";
import type { ChatThreadExpectation } from "@stll/api-contract/chat-thread-state";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import { SSE_SILENCE_BOUND_MS } from "@stll/api-contract/sse-heartbeat";
import { hedgedAttempts } from "@stll/concurrency/hedged-attempts";

import { SignedOutError } from "@/connection/errors";
import {
  fetchWithTimeout,
  isAborted,
  readBeforeAbort,
} from "@/connection/http";
import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import {
  ApiRequestError,
  refusalCode,
  requestApi,
  withAccessToken,
} from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { answerBlocks, messageText, readsToolInput } from "@/state/chat-answer";
import { attachmentParts } from "@/state/chat-attachments";
import type { ReadyFile } from "@/state/chat-attachments";
import { sayCommand } from "@/state/chat-commands";
import type { RequestFailure } from "@/state/chat-commands";
import {
  streamedFailureProvider,
  streamedTurnFailure,
} from "@/state/chat-failure";
import { contextNoticeIn, shownLocalRunNotices } from "@/state/chat-messages";
import type { ChatEntry, ChatRetry } from "@/state/chat-messages";
import { storedToolInput } from "@/state/chat-tool-input";
import { chatTurnBodyFor } from "@/state/chat-turn-body";
import type { ChatTurnBody, ServableBody } from "@/state/chat-turn-body";

/** One server-sent event: the id it carried, if any, and its data lines joined. */
type SseEvent = {
  readonly id: string | undefined;
  readonly data: string;
};

/**
 * Reads server-sent events out of a body that arrives in arbitrary pieces.
 * A line split across two chunks, or a CRLF split between them, waits for
 * the rest; comment lines (the server's heartbeat) and fields this client
 * does not use are skipped.
 */
export const createSseParser = () => {
  let pending = "";
  let id: string | undefined = undefined;
  let data: string[] = [];

  return (chunk: string): SseEvent[] => {
    pending += chunk;
    const events: SseEvent[] = [];
    // A trailing CR may be the first half of a CRLF, so it waits for the
    // next chunk; the last piece of the split is a line still arriving.
    const heldCr = pending.endsWith("\r");
    const lines = (heldCr ? pending.slice(0, -1) : pending).split(
      /\r\n|\n|\r/u,
    );
    pending = `${lines.pop() ?? ""}${heldCr ? "\r" : ""}`;
    for (const line of lines) {
      if (line === "") {
        if (data.length > 0) {
          events.push({ id, data: data.join("\n") });
          data = [];
        }
        continue;
      }
      if (line.startsWith(":")) {
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      const rawValue = colon === -1 ? "" : line.slice(colon + 1);
      const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
      if (field === "data") {
        data.push(value);
      } else if (field === "id") {
        id = value;
      }
    }
    return events;
  };
};

/**
 * The AG-UI events an answer is drawn from. Everything else the run sends
 * (snapshots, custom progress) passes as `ignored`, so an event this build
 * has never seen does not end the stream. The answer's text and reasoning
 * events carry its context notice in their `metadata`, as the server stamps
 * it on the first of them after the notice changes.
 */
const chatEventSchema = v.union([
  v.object({
    type: v.literal("TEXT_MESSAGE_START"),
    messageId: v.string(),
    metadata: v.optional(v.unknown()),
  }),
  v.object({
    type: v.literal("TEXT_MESSAGE_CONTENT"),
    delta: v.string(),
    metadata: v.optional(v.unknown()),
  }),
  v.object({
    type: v.literal("TEXT_MESSAGE_END"),
    metadata: v.optional(v.unknown()),
  }),
  v.object({ type: v.literal("REASONING_MESSAGE_START") }),
  v.object({
    type: v.literal("REASONING_MESSAGE_CONTENT"),
    delta: v.string(),
    metadata: v.optional(v.unknown()),
  }),
  v.object({
    type: v.literal("TOOL_CALL_START"),
    toolCallId: v.string(),
    toolCallName: v.string(),
    // Where a call of a coding agent's subagent names the subagent's step.
    metadata: v.optional(v.unknown()),
  }),
  v.object({
    type: v.literal("TOOL_CALL_ARGS"),
    toolCallId: v.string(),
    delta: v.string(),
  }),
  v.object({ type: v.literal("TOOL_CALL_END"), toolCallId: v.string() }),
  v.object({
    type: v.literal("TOOL_CALL_RESULT"),
    toolCallId: v.string(),
    content: v.optional(v.string()),
    // `output-error` for a call that failed or was cancelled, which the
    // stored message keeps as an errored call.
    state: v.optional(v.string()),
  }),
  v.object({
    type: v.literal("RUN_FINISHED"),
    outcome: v.optional(v.looseObject({ type: v.string() })),
  }),
  // `message` names the failure, as the stored answer's outcome does, and
  // `metadata` the provider behind it.
  v.object({
    type: v.literal("RUN_ERROR"),
    message: v.optional(v.unknown()),
    metadata: v.optional(v.unknown()),
  }),
  // What became of a message steered into the turn (`steerChatTurn`).
  v.object({
    type: v.literal("CUSTOM"),
    name: v.literal(CHAT_LOCAL_RUN_STEER_EVENT),
    value: chatLocalRunSteerEventSchema,
  }),
  // Whether the turn takes a message mid-turn, as the server knows it.
  v.object({
    type: v.literal("CUSTOM"),
    name: v.literal(CHAT_TURN_STEERING_EVENT),
    value: chatTurnSteeringEventSchema,
  }),
]);

export type ChatEvent = v.InferOutput<typeof chatEventSchema>;

/** An event's data, or undefined when it is not one an answer is drawn from. */
export const parseChatEvent = (data: string): ChatEvent | undefined => {
  const json = Result.try(() => JSON.parse(data) as unknown);
  if (Result.isError(json)) {
    return undefined;
  }
  const parsed = v.safeParse(chatEventSchema, json.value);
  return parsed.success ? parsed.output : undefined;
};

/**
 * How an answer ended: still arriving, done, stopped by the person, waiting
 * for the person's input (an approval or a question; the stored thread says
 * which), or failed.
 */
export type AnswerStatus =
  "streaming" | "finished" | "stopped" | "needs-input" | "failed";

/**
 * A part of an answer as it arrives, in the shape of a stored message's
 * part, so both draw through `answerBlocks`: text, reasoning, and tool
 * calls, each complete once its result came back, or errored when the
 * result says the call failed or was cancelled.
 */
type StreamedPart =
  | { readonly type: "text" | "thinking"; readonly content: string }
  | {
      readonly type: "tool-call";
      readonly id: string;
      readonly name: string;
      readonly state: "input-streaming" | "complete" | "error";
      /**
       * What a step a coding agent took on the person's computer, or a
       * code step, was given: its arguments as they arrive, then, once
       * whole, read as the input a stored call keeps, so the live step is
       * titled and summed up as the stored one (a code step's script names
       * its reads). No other call's arguments are kept.
       */
      readonly args?: string;
      readonly input?: unknown;
      /**
       * The subagent step that made the call, kept as the stored call's
       * metadata names it, so a live answer groups as the stored one does.
       * Nothing else of a start's metadata is kept.
       */
      readonly metadata?: SubagentLink;
      readonly output?: unknown;
    };

type SubagentLink = {
  readonly [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: string;
};

/** A start's subagent link as a part keeps it, or nothing without one. */
const subagentLinkOf = (
  metadata: unknown,
): { readonly metadata?: SubagentLink } => {
  const parent = chatLocalRunParentCallId(metadata);
  return parent === null
    ? {}
    : { metadata: { [CHAT_LOCAL_RUN_PARENT_CALL_METADATA_KEY]: parent } };
};

type ContinuedResult = {
  readonly id: string;
  readonly state: "complete" | "error";
  readonly output: unknown;
};

/**
 * An answer as it arrives: its parts in order, where it stands, and what its
 * context left out.
 */
export type StreamedAnswer = {
  readonly messageId: string | undefined;
  readonly parts: readonly StreamedPart[];
  /** Results of calls the paused message holds, which the turn continues. */
  readonly continuedResults?: readonly ContinuedResult[];
  readonly status: AnswerStatus;
  readonly contextNotice: ChatContextNotice | null;
  /**
   * What the run on the person's computer asked them, each in its latest
   * state, as the stream restates it on the answer's metadata: it waits
   * beside the running turn, which the card answers while it streams.
   */
  readonly localRunRequests: readonly ChatLocalRunRequest[];
  /**
   * What the run on the person's computer said about itself, each notice in
   * its latest state, as the stream restates it on the answer's metadata.
   */
  readonly localRunNotices: readonly ChatLocalRunNotice[];
  /** The run's agent has not been heard from for a while. */
  readonly localRunSilent: boolean;
  /** Why the run failed, once its error event said. */
  readonly failure?: AIErrorKind;
  /** The provider the failure names, if it names one. */
  readonly failureProvider?: string;
  /** The agent on the computer the failure names, if it names one. */
  readonly failureHarness?: ChatLocalRunHarness;
};

export const EMPTY_ANSWER: StreamedAnswer = {
  messageId: undefined,
  parts: [],
  status: "streaming",
  contextNotice: null,
  localRunRequests: [],
  localRunNotices: [],
  localRunSilent: false,
};

/** An ask-user call as a continuation carries it once answered. */
const answeredAskSchema = v.object({
  type: v.literal("tool-call"),
  id: v.string(),
  name: v.literal(ASK_USER_TOOL_NAME),
  state: v.literal("complete"),
  input: v.optional(v.unknown()),
  arguments: v.optional(v.string()),
  output: v.unknown(),
});

/**
 * How the answer to a continuation opens: with the questions the person just
 * answered, since the stored message on screen still holds them open. The
 * stored thread, read once the turn ends, shows them the same.
 */
export const continuedAnswer = (
  continuationParts: readonly unknown[],
): StreamedAnswer => ({
  ...EMPTY_ANSWER,
  parts: continuationParts.flatMap((part): StreamedPart[] => {
    const ask = v.safeParse(answeredAskSchema, part);
    if (!ask.success) {
      return [];
    }
    const { id, name, output, state, type } = ask.output;
    return [
      { type, id, name, state, input: storedToolInput(ask.output), output },
    ];
  }),
});

/**
 * A start that only restates what the run asked: the server's own, never
 * the start of text.
 */
const restatesRequests = (metadata: unknown) =>
  typeof metadata === "object" &&
  metadata !== null &&
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY in metadata;

/**
 * A start that only restates what the run said about itself: the server's
 * own, never the start of text.
 */
const restatesNotices = (metadata: unknown) =>
  typeof metadata === "object" &&
  metadata !== null &&
  CHAT_LOCAL_RUN_NOTICES_METADATA_KEY in metadata;

/** The answer's notice as an event's metadata changes it, or as it was. */
const noticeAfter = (
  answer: StreamedAnswer,
  metadata: unknown,
): ChatContextNotice | null => {
  // `null` is a change too: it withdraws the notice.
  const stated = contextNoticeIn(metadata);
  return stated === undefined ? answer.contextNotice : stated;
};

/**
 * The parts with `delta` added to the last one of `type`'s kind, or to a
 * new one when another kind of part came since.
 */
const appendDelta = (
  parts: readonly StreamedPart[],
  type: "text" | "thinking",
  delta: string,
): StreamedPart[] => {
  const last = parts.at(-1);
  return last?.type === type
    ? [...parts.slice(0, -1), { type, content: `${last.content}${delta}` }]
    : [...parts, { type, content: delta }];
};

/**
 * A tool result's content, or a call's whole arguments: the JSON it
 * carries, or the text as it came.
 */
const resultOutput = (content: string | undefined): unknown => {
  if (content === undefined) {
    return undefined;
  }
  const parsed = Result.try(() => JSON.parse(content) as unknown);
  return Result.isOk(parsed) ? parsed.value : content;
};

/**
 * One event applied to the answer. Each text and each stretch of reasoning
 * grows as it streams; a tool call runs from its start until its result
 * comes back. The parts stay in the order they arrived, as a stored
 * message keeps them.
 */
export const applyChatEvent = (
  answer: StreamedAnswer,
  event: ChatEvent,
): StreamedAnswer => {
  switch (event.type) {
    case "TEXT_MESSAGE_START": {
      if (restatesRequests(event.metadata)) {
        return {
          ...answer,
          localRunRequests: chatLocalRunRequestsOf(event.metadata),
        };
      }
      if (restatesNotices(event.metadata)) {
        return {
          ...answer,
          localRunNotices: chatLocalRunNoticesOf(event.metadata),
          localRunSilent: isChatLocalRunSilent(event.metadata),
        };
      }
      return {
        ...answer,
        messageId: answer.messageId ?? event.messageId,
        parts: [...answer.parts, { type: "text", content: "" }],
        contextNotice: noticeAfter(answer, event.metadata),
      };
    }
    case "TEXT_MESSAGE_CONTENT": {
      return {
        ...answer,
        parts: appendDelta(answer.parts, "text", event.delta),
        contextNotice: noticeAfter(answer, event.metadata),
      };
    }
    case "TEXT_MESSAGE_END": {
      return {
        ...answer,
        contextNotice: noticeAfter(answer, event.metadata),
      };
    }
    case "REASONING_MESSAGE_START": {
      return {
        ...answer,
        parts: [...answer.parts, { type: "thinking", content: "" }],
      };
    }
    case "REASONING_MESSAGE_CONTENT": {
      return {
        ...answer,
        parts: appendDelta(answer.parts, "thinking", event.delta),
        contextNotice: noticeAfter(answer, event.metadata),
      };
    }
    case "TOOL_CALL_START": {
      return {
        ...answer,
        parts: [
          ...answer.parts,
          {
            type: "tool-call",
            id: event.toolCallId,
            name: event.toolCallName,
            state: "input-streaming",
            ...subagentLinkOf(event.metadata),
          },
        ],
      };
    }
    case "TOOL_CALL_ARGS": {
      return {
        ...answer,
        parts: answer.parts.map((part): StreamedPart =>
          part.type === "tool-call" &&
          part.id === event.toolCallId &&
          readsToolInput(part.name)
            ? { ...part, args: `${part.args ?? ""}${event.delta}` }
            : part,
        ),
      };
    }
    case "TOOL_CALL_END": {
      return {
        ...answer,
        parts: answer.parts.map((part): StreamedPart => {
          if (
            part.type !== "tool-call" ||
            part.id !== event.toolCallId ||
            part.args === undefined
          ) {
            return part;
          }
          const { args, ...call } = part;
          return { ...call, input: resultOutput(args) };
        }),
      };
    }
    case "TOOL_CALL_RESULT": {
      const result: ContinuedResult = {
        id: event.toolCallId,
        state: event.state === "output-error" ? "error" : "complete",
        output: resultOutput(event.content),
      };
      const isItsCall = (part: StreamedPart) =>
        part.type === "tool-call" && part.id === result.id;
      return answer.parts.some(isItsCall)
        ? {
            ...answer,
            parts: answer.parts.map((part): StreamedPart =>
              part.type === "tool-call" && part.id === result.id
                ? { ...part, ...result }
                : part,
            ),
          }
        : {
            ...answer,
            continuedResults: [...(answer.continuedResults ?? []), result],
          };
    }
    case "RUN_FINISHED": {
      return { ...answer, status: finishedStatus(event.outcome?.type) };
    }
    case "RUN_ERROR": {
      const failureProvider = streamedFailureProvider(event.metadata);
      const failureHarness = chatLocalRunFailedHarnessOf(event.metadata);
      return {
        ...answer,
        status: "failed",
        failure: streamedTurnFailure(event.message),
        ...(failureProvider === undefined ? {} : { failureProvider }),
        ...(failureHarness === null ? {} : { failureHarness }),
      };
    }
    // A steer's outcome and the turn's steering are the turn's to act on,
    // not part of the answer.
    case "CUSTOM": {
      return answer;
    }
    default: {
      event satisfies never;
      return panic("Unknown chat event");
    }
  }
};

function finishedStatus(outcome: string | undefined): AnswerStatus {
  if (outcome === "cancelled") {
    return "stopped";
  }
  if (outcome === "interrupt") {
    return "needs-input";
  }
  return "finished";
}

/**
 * The answer's parts as they stand once it ended. A call still open when
 * the run failed or was stopped never finished: it is cut off, errored with
 * no result as the stored message keeps it, so its step and the subagent it
 * belongs to do not read as still under way. A turn that waits for the
 * person keeps its open call: the stored thread, read next, says what for.
 */
const endedParts = ({
  parts,
  status,
}: StreamedAnswer): readonly StreamedPart[] =>
  status === "failed" || status === "stopped"
    ? parts.map((part): StreamedPart =>
        part.type === "tool-call" && part.state === "input-streaming"
          ? {
              type: "tool-call",
              id: part.id,
              name: part.name,
              state: "error",
              ...(part.input === undefined ? {} : { input: part.input }),
              ...(part.metadata === undefined
                ? {}
                : { metadata: part.metadata }),
            }
          : part,
      )
    : parts;

/**
 * What a turn that ended did: the parts of the paused message it continues,
 * with the results that came since, then its own.
 */
export const turnParts = (
  answer: StreamedAnswer,
  continued: ChatEntry["answerParts"] = [],
): NonNullable<ChatEntry["answerParts"]> => {
  const results = new Map(
    (answer.continuedResults ?? []).map((result) => [result.id, result]),
  );
  return [
    ...continued.map((part) => {
      const result =
        part.type === "tool-call" && typeof part.id === "string"
          ? results.get(part.id)
          : undefined;
      return result === undefined ? part : { ...part, ...result };
    }),
    ...endedParts(answer),
  ];
};

/** The answer drawn as a thread entry, so it renders like a stored one. */
export const answerEntry = (
  answer: StreamedAnswer,
  createdAt: string,
): ChatEntry => ({
  id: answer.messageId ?? "streaming-answer",
  role: "assistant",
  createdAt,
  text: messageText(answer.parts),
  blocks: answerBlocks(endedParts(answer), answer.localRunRequests),
  files: [],
  // The stored answer names its drafts once the thread is read again.
  drafts: [],
  contextNotice: answer.contextNotice,
  ...shownLocalRunNotices(answer.localRunNotices),
  ...(answer.localRunSilent && answer.status === "streaming"
    ? { localRunSilent: true }
    : {}),
});

/**
 * The body `POST /v1/chat` takes: an AG-UI run envelope whose forwarded
 * props carry the message, repeated as `data`, and named again in
 * `messages`; the server refuses an envelope whose copies disagree. The
 * phone redacts nothing itself, so the text goes as written; a thread that
 * has sent anonymized text asks the server to anonymize this message too,
 * so continuing it from the phone does not undo its protection. Attached
 * files ride in the message after its text, as the web sends them.
 */
export const chatSendBody = ({
  anonymized,
  expectedThread,
  files = [],
  matterId,
  messageId,
  runId,
  runTarget,
  shownPlace,
  text,
  threadId,
}: {
  /** The thread has sent anonymized text before. */
  readonly anonymized: boolean;
  /** Whether this phone has seen the thread stored. */
  readonly expectedThread: ChatThreadExpectation;
  readonly files?: readonly ReadyFile[];
  /** The thread's matter; the server refuses a matter's thread sent to as global. */
  readonly matterId: string | undefined;
  readonly messageId: string;
  readonly runId: string;
  /** Where the turn runs; unnamed, where the thread does. */
  readonly runTarget?: ChatRunTarget | undefined;
  /** Where the member was shown that the thread runs. */
  readonly shownPlace?: ChatRunPlace | undefined;
  readonly text: string;
  readonly threadId: string;
}) => {
  const forwarded = {
    ...turnScope({ anonymized, matterId, runId, threadId }),
    expectedThread,
    ...(runTarget === undefined ? {} : { runTarget }),
    ...(shownPlace === undefined ? {} : { shownPlace }),
    message: userMessage({ files, messageId, text }),
  };
  return {
    threadId,
    runId,
    state: {},
    messages: [{ id: messageId, role: "user", content: text }],
    tools: [],
    context: [],
    forwardedProps: forwarded,
    data: forwarded,
  };
};

/** A message the person wrote, with its files after its text. */
const userMessage = ({
  files,
  messageId,
  text,
}: {
  readonly files: readonly ReadyFile[];
  readonly messageId: string;
  readonly text: string;
}) => ({
  id: messageId,
  role: "user",
  parts: [
    ...(text === "" ? [] : [{ type: "text", content: text }]),
    ...attachmentParts(files),
  ],
});

/** The thread's matter, and how its text is sent. */
const sendScope = ({
  anonymized,
  matterId,
}: {
  readonly anonymized: boolean;
  readonly matterId: string | undefined;
}) => ({
  ...(matterId === undefined ? {} : { workspaceId: matterId }),
  sendMode: anonymized ? "anonymized" : "rawOverride",
});

/**
 * What every request about a thread's turn names: the thread, the new run,
 * the thread's matter, and how its text is sent.
 */
const turnScope = ({
  anonymized,
  matterId,
  runId,
  threadId,
}: {
  readonly anonymized: boolean;
  readonly matterId: string | undefined;
  readonly runId: string;
  readonly threadId: string;
}) => ({ threadId, runId, ...sendScope({ anonymized, matterId }) });

/**
 * A message the server keeps queued until the thread is free: what a send
 * forwards, without its thread and run, under the same message id. It names
 * the place it was shown (`queuedShownPlace`): the thread may run elsewhere by
 * then.
 */
export const queuedChatSend = ({
  anonymized,
  files = [],
  matterId,
  messageId,
  shownPlace,
  text,
}: {
  readonly anonymized: boolean;
  readonly files?: readonly ReadyFile[];
  readonly matterId: string | undefined;
  readonly messageId: string;
  /** Undefined only where the message may name none. */
  readonly shownPlace: ChatRunPlace | undefined;
  readonly text: string;
}) => ({
  ...sendScope({ anonymized, matterId }),
  ...(shownPlace === undefined ? {} : { shownPlace }),
  message: userMessage({ files, messageId, text }),
});

/**
 * A continuation: the answer to what a paused turn waits for, which resumes
 * it in a new run. The paused assistant message goes back with the calls the
 * answer settles, the paused run is named as the parent, and each interrupt
 * gets its resume item, at the top level and again in the forwarded props,
 * as the web sends one. It names where the turn that asked runs, so the
 * answer reaches that turn whatever target the thread takes next.
 */
export const chatContinueBody = ({
  anonymized,
  continuation: { messageId, parentRunId, parts, resume, shownCallInputs },
  matterId,
  runId,
  runTarget,
  threadId,
}: {
  readonly anonymized: boolean;
  readonly continuation: ChatContinuation;
  readonly matterId: string | undefined;
  readonly runId: string;
  readonly runTarget: ChatCloudRunTarget | undefined;
  readonly threadId: string;
}) => {
  // Snapshot-less cloud replies use the API's assistant message form.
  // Never send locally generated card keys as server interrupt ids.
  const binding = parentRunId === null ? {} : { parentRunId, resume };
  const forwarded = {
    ...turnScope({ anonymized, matterId, runId, threadId }),
    expectedThread: CHAT_THREAD_EXPECTATION.stored,
    ...(runTarget === undefined ? {} : { runTarget }),
    message: { id: messageId, role: "assistant", parts },
    ...(shownCallInputs.length === 0 ? {} : { shownCallInputs }),
    ...binding,
  };
  return {
    threadId,
    runId,
    state: {},
    messages: [{ id: messageId, role: "assistant" }],
    tools: [],
    context: [],
    forwardedProps: forwarded,
    data: forwarded,
    ...binding,
  };
};

/**
 * Answers the thread's latest message again: the stored message goes back
 * as it is, asking for a regeneration, which replaces the answer that
 * failed. It names no run target, as every send here but an answer: the
 * server runs the turn where its thread runs, at a level the organization
 * allows.
 */
export const chatRegenerateBody = ({
  anonymized,
  matterId,
  retry: { messageId, parts },
  runId,
  shownPlace,
  threadId,
}: {
  readonly anonymized: boolean;
  readonly matterId: string | undefined;
  readonly retry: ChatRetry;
  readonly runId: string;
  readonly shownPlace?: ChatRunPlace | undefined;
  readonly threadId: string;
}) => {
  const forwarded = {
    ...turnScope({ anonymized, matterId, runId, threadId }),
    expectedThread: CHAT_THREAD_EXPECTATION.stored,
    ...(shownPlace === undefined ? {} : { shownPlace }),
    message: { id: messageId, role: "user", parts },
    turnIntent: CHAT_TURN_INTENT.regenerate,
  };
  return {
    threadId,
    runId,
    state: {},
    messages: [{ id: messageId, role: "user" }],
    tools: [],
    context: [],
    forwardedProps: forwarded,
    data: forwarded,
  };
};

/**
 * Replaces one of the person's stored messages with its edit and answers it
 * again ("Edit from here", as the web sends it): the edited message goes
 * under the same id, naming itself as where the thread is cut, so the
 * server drops it and every later turn before the model runs.
 */
export const chatEditBody = ({
  anonymized,
  matterId,
  messageId,
  parts,
  runId,
  shownPlace,
  threadId,
}: {
  readonly anonymized: boolean;
  readonly matterId: string | undefined;
  readonly messageId: string;
  readonly parts: readonly unknown[];
  readonly runId: string;
  readonly shownPlace?: ChatRunPlace | undefined;
  readonly threadId: string;
}) => {
  const forwarded = {
    ...turnScope({ anonymized, matterId, runId, threadId }),
    expectedThread: CHAT_THREAD_EXPECTATION.stored,
    ...(shownPlace === undefined ? {} : { shownPlace }),
    message: { id: messageId, role: "user", parts },
    turnIntent: CHAT_TURN_INTENT.edit,
    truncateAfterMessageId: messageId,
  };
  return {
    threadId,
    runId,
    state: {},
    messages: [{ id: messageId, role: "user" }],
    tools: [],
    context: [],
    forwardedProps: forwarded,
    data: forwarded,
  };
};

/** The paused message an answer continues, and what the answer carries. */
type ChatContinuation = {
  readonly messageId: string;
  readonly parentRunId: string | null;
  readonly parts: readonly unknown[];
  readonly resume: readonly { readonly interruptId: string }[];
  /** The allowed calls whose card showed what is kept for them to send. */
  readonly shownCallInputs: readonly string[];
};

/**
 * The part of a streaming fetch this module reads. The platform fetch in
 * React Native buffers the whole body, so the app passes Expo's, which
 * streams it; tests pass Bun's.
 */
export type StreamFetch = (
  url: string,
  init: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get: (name: string) => string | null };
  /** A refusal's body, which names why. */
  readonly json: () => Promise<unknown>;
  readonly body: {
    getReader: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array | undefined }>;
      cancel: () => Promise<void>;
    };
  } | null;
}>;

/** A stream ended: its last event id, so a dropped connection can pick up after it. */
export type StreamEnd = {
  readonly lastEventId: string | undefined;
  readonly queued?: boolean;
};

/**
 * A stream broke: why, and the last event id read before it did. The
 * events up to it are already drawn, so a rejoin must pick up after it
 * rather than replay them into the answer a second time.
 */
export type StreamBreak = StreamEnd & RequestFailure;

/** Waiting longer than this for a run to answer means the connection is gone. */
const STREAM_CONNECT_TIMEOUT_MS = 20_000;

/**
 * The slowest upload a send still waits for, in bytes per millisecond
 * (about 400 kbit/s), and the longest it waits at all: as long as a signed
 * storage upload lives.
 */
const SLOW_UPLOAD_BYTES_PER_MS = 50;
const STREAM_UPLOAD_TIMEOUT_MS = 5 * 60_000;

/**
 * How long a request waits for the run to answer. A message with files
 * carries them in its body, which must go up first; it gets the time a slow
 * phone network takes to send it, on top of the usual wait.
 */
export const streamConnectTimeout = (bodyLength: number): number =>
  Math.min(
    STREAM_CONNECT_TIMEOUT_MS +
      Math.ceil(bodyLength / SLOW_UPLOAD_BYTES_PER_MS),
    STREAM_UPLOAD_TIMEOUT_MS,
  );

/** One request of a stream: how to end it, and when it gives up. */
type ChatAttempt = {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly deadline: ReturnType<typeof setTimeout>;
};

type OpenedChatAttempt = {
  readonly attempt: ChatAttempt;
  readonly response: Awaited<ReturnType<StreamFetch>>;
};

/** Resolves after `ms`, or once `signal` is aborted. */
type HedgeWait = (ms: number, signal: AbortSignal) => Promise<void>;

/**
 * Opens a member's command (a send, an answer) under its command id, as the
 * web does (`@stll/api-contract/chat-command`): an attempt whose response is
 * lost is followed by the next one at once, and one unanswered after the
 * confirmation time (or the upload-aware connect time, when longer) by the
 * next one too, left running, since abandoning a request the server is
 * still preparing would stop the turn it accepted. At most
 * `CHAT_COMMAND_MAX_RETRIES` attempts follow the first, each given up only
 * once the whole retry window has passed. The first response that arrives
 * is the command's: the server's receipt makes the others replays of it.
 */
const openChatCommand = async ({
  connectMs,
  onLateAnswer,
  open,
  signal,
  wait,
}: {
  readonly connectMs: number;
  /** Takes the answer of an attempt the command does not go by. */
  readonly onLateAnswer: (late: OpenedChatAttempt) => void;
  readonly open: (deadlineMs: number) => Promise<OpenedChatAttempt>;
  readonly signal: AbortSignal;
  readonly wait: HedgeWait | undefined;
}) => {
  const hedgeAfterMs = Math.max(CHAT_COMMAND_CONFIRMATION_MS, connectMs);
  return await hedgedAttempts({
    attempt: async () =>
      await open(hedgeAfterMs * (CHAT_COMMAND_MAX_RETRIES + 1)),
    hedgeAfterMs,
    // Every failure but the member leaving lost the response.
    isLost: () => !signal.aborted,
    maxRetries: CHAT_COMMAND_MAX_RETRIES,
    onLateAnswer,
    wait,
  });
};

const NO_INTERRUPTS: ReadonlySet<string> = new Set();

type ReadAnswerOptions = {
  readonly attempt: ChatAttempt;
  readonly command: ChatCommandTry | undefined;
  readonly resumed: ReadonlySet<string>;
};

/** What `response` says of its request, and of why it refused it. */
const readAnswer = async (
  response: OpenedChatAttempt["response"],
  { attempt, command, resumed }: ReadAnswerOptions,
) => {
  // A refusal names why, so a send the server queues instead of starting can
  // be queued under the same message id. Its body is read within the
  // connection's deadline: a stalled one is aborted and the status still
  // answers.
  const refusal: unknown = response.ok
    ? undefined
    : await readBeforeAbort(response.json(), attempt.signal).catch(
        () => undefined,
      );
  const code = refusalCode(refusal);
  const outcome = chatRequestOutcomeOf({
    code,
    commandId: command?.id ?? null,
    headers: response.headers,
    resumed,
    status: response.status,
  });
  // A refusal names the turn too once the server has stored the message, so
  // the thread, not the draft, holds what was sent. A replay of an earlier
  // attempt of the command names the turn that attempt started, which the
  // phone follows as its own.
  const turnId =
    outcome.type === "refused" || outcome.type === "given_back"
      ? null
      : outcome.turnId;
  return { code, outcome, refusal, turnId };
};

type HearLateAnswerOptions = {
  readonly command: ChatCommandTry;
  readonly resumed: ReadonlySet<string>;
};

/** Hears an answer of the command beside the one it goes by, which says as
 *  much of its own attempt. */
const hearLateAnswer = async (
  { attempt, response }: OpenedChatAttempt,
  { command, resumed }: HearLateAnswerOptions,
) => {
  const { outcome } = await readAnswer(response, { attempt, command, resumed });
  clearTimeout(attempt.deadline);
  command.alsoAnswered(outcome);
  // A refusal is read to its end; a stream nobody follows is not.
  if (response.ok) {
    await response.body
      ?.getReader()
      .cancel()
      .catch(() => undefined);
  }
};

type OpenChatRequestOptions = {
  readonly command: ChatCommandTry | undefined;
  readonly connectMs: number;
  readonly open: (deadlineMs: number) => Promise<OpenedChatAttempt>;
  readonly resumed: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly wait: HedgeWait | undefined;
};

/** The answer a request goes by: of its one attempt, or of a command's. */
const openChatRequest = async ({
  command,
  connectMs,
  open,
  resumed,
  signal,
  wait,
}: OpenChatRequestOptions): Promise<Result<OpenedChatAttempt, unknown>> => {
  if (command === undefined) {
    return await Result.tryPromise({
      try: async () => await open(connectMs),
      catch: (cause) => cause,
    });
  }
  const opened = await openChatCommand({
    connectMs,
    onLateAnswer: (late) => {
      void hearLateAnswer(late, { command, resumed });
    },
    open,
    signal,
    wait,
  });
  return opened.mapError(({ error }) => error);
};

/** Whether the server may have the request that `answer`, if any, answered;
 *  null once it is known to. */
const undeliveredOf = (
  answer: ChatRequestOutcome | null,
  command: ChatCommandTry | undefined,
): ChatUndelivered | null => {
  if (answer === null) {
    return command?.unanswered() ?? "unknown";
  }
  const end = command?.conclude(answer) ?? chatRequestEndOf(answer);
  return end.type === "failed" ? end.delivery : null;
};

/** How an ended request went: 202 queues the message and streams nothing. */
const streamEndOf = (
  lastEventId: string | undefined,
  status: number,
): StreamEnd =>
  status === 202 ? { lastEventId, queued: true } : { lastEventId };

/**
 * Opens one SSE request and hands each answer event to `onEvent` as it
 * arrives. The turn id the server names in its response reaches `onTurn`
 * before any event. Aborting `signal` ends the read without an error.
 *
 * Only the wait for the response has a deadline. The stream is bounded by its
 * liveness, never by how long it has run: the server writes a keep-alive
 * frame whenever a turn has nothing to say, so one that stays silent past
 * `SSE_SILENCE_BOUND_MS` has lost its connection and breaks, to be rejoined.
 */
const readChatStream = async ({
  body,
  command,
  fetch,
  lastEventId,
  method,
  onEvent,
  onTurn,
  path,
  resumed = NO_INTERRUPTS,
  signal,
  source,
  wait,
}: {
  readonly body?: string;
  /**
   * The member's command (a send, an answer) this request carries, under the
   * id it is sent again with when its response is lost.
   */
  readonly command?: ChatCommandTry | undefined;
  readonly fetch: StreamFetch;
  readonly lastEventId?: string | undefined;
  readonly method: "GET" | "POST";
  readonly onEvent: (event: ChatEvent) => void;
  readonly onTurn?: (turnId: string) => void;
  readonly path: string;
  /** The interrupts the request gives answers to. */
  readonly resumed?: ReadonlySet<string>;
  readonly signal: AbortSignal;
  readonly source: AccessTokenSource;
  readonly wait?: HedgeWait | undefined;
}): Promise<Result<StreamEnd, StreamBreak>> => {
  const session = source.session();
  if (session === undefined) {
    return Result.err({
      lastEventId,
      error: new SignedOutError({
        message: "The session is no longer current",
      }),
      undelivered: undeliveredOf(null, command),
    });
  }
  const url = `${session.serverUrl}${path}`;
  // Kept outside the request so a stream that breaks part way still reports
  // the last event it delivered.
  let lastId = lastEventId;
  /** The answer the request goes by. */
  let answer: ChatRequestOutcome | null = null;
  const ended = await withAccessToken(source, async (token) => {
    if (answer !== null) {
      // Refused for its access token, it goes out again under a fresh one.
      command?.alsoAnswered(answer);
      answer = null;
    }
    if (isAborted(signal)) {
      return Result.ok({ lastEventId: lastId });
    }
    const connectMs = streamConnectTimeout(body?.length ?? 0);
    const attempts: ChatAttempt[] = [];
    const open = async (deadlineMs: number) => {
      if (isAborted(signal)) {
        return await Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      const controller = new AbortController();
      const abort = () => {
        controller.abort();
      };
      signal.addEventListener("abort", abort);
      const attempt: ChatAttempt = {
        signal: controller.signal,
        abort,
        deadline: setTimeout(abort, deadlineMs),
      };
      attempts.push(attempt);
      command?.attempted();
      const response = await readBeforeAbort(
        fetch(url, {
          method,
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${token}`,
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
            ...(lastEventId === undefined
              ? {}
              : { "Last-Event-ID": lastEventId }),
            ...(command === undefined
              ? {}
              : { [CHAT_COMMAND_ID_HEADER]: command.id }),
          },
          ...(body === undefined ? {} : { body }),
          signal: controller.signal,
        }),
        controller.signal,
      );
      return { attempt, response };
    };
    const opened = await openChatRequest({
      command,
      connectMs,
      open,
      resumed,
      signal,
      wait,
    });
    const release = (winner?: ChatAttempt) => {
      for (const entry of attempts) {
        clearTimeout(entry.deadline);
        signal.removeEventListener("abort", entry.abort);
        if (entry !== winner) {
          entry.abort();
        }
      }
    };
    if (isAborted(signal)) {
      release();
      return Result.ok({ lastEventId: lastId });
    }
    if (Result.isError(opened)) {
      release();
      return Result.err(
        new ApiRequestError({
          message: `The stream from ${url} broke`,
          cause: opened.error,
        }),
      );
    }
    const { attempt, response } = opened.value;
    const read = await Result.tryPromise({
      try: async () => {
        const { code, outcome, refusal, turnId } = await readAnswer(response, {
          attempt,
          command,
          resumed,
        });
        answer = outcome;
        if (turnId !== null) {
          onTurn?.(turnId);
        }
        clearTimeout(attempt.deadline);
        if (!response.ok || response.status === 202 || response.body === null) {
          return { status: response.status, code, refusal };
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parse = createSseParser();
        while (!isAborted(signal)) {
          const silenceTimer = setTimeout(attempt.abort, SSE_SILENCE_BOUND_MS);
          const chunk = await readBeforeAbort(
            reader.read(),
            attempt.signal,
          ).finally(() => {
            clearTimeout(silenceTimer);
          });
          if (chunk.done || isAborted(signal)) {
            break;
          }
          for (const event of parse(
            decoder.decode(chunk.value, { stream: true }),
          )) {
            if (isAborted(signal)) {
              break;
            }
            lastId = event.id ?? lastId;
            const parsed = parseChatEvent(event.data);
            if (parsed !== undefined) {
              onEvent(parsed);
            }
          }
        }
        return { status: response.status, code: undefined, refusal: undefined };
      },
      catch: (cause) =>
        cause instanceof ApiRequestError
          ? cause
          : new ApiRequestError({
              message: `The stream from ${url} broke`,
              cause,
            }),
    });
    release(attempt);
    if (isAborted(signal)) {
      return Result.ok({ lastEventId: lastId });
    }
    if (Result.isError(read)) {
      return Result.err(read.error);
    }
    const { status, code, refusal } = read.value;
    if (status < 200 || status >= 300) {
      return Result.err(
        new ApiRequestError({
          message: `The request to ${url} responded ${status}`,
          status,
          code,
          // A shared chat's refusal names the matters it is about.
          refusal,
        }),
      );
    }
    return Result.ok(streamEndOf(lastId, status));
  });
  const undelivered = undeliveredOf(answer, command);
  return ended.mapError((error) => ({
    error,
    lastEventId: lastId,
    undelivered,
  }));
};

const turnPath = (threadId: string, turnId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}`;

/** A matter's thread names its matter, or the server refuses it as out of scope. */
const scopeQuery = (matterId: string | undefined) =>
  matterId === undefined ? "" : `?workspaceId=${encodeURIComponent(matterId)}`;

/**
 * Posts a turn's request and streams its answer. Every send, answer, retry
 * and edit goes out here, so none carries a field its server refuses: one the
 * app cannot tell a server takes does not compile (`ServableBody`).
 */
const postChatTurn = async <TBody extends ChatTurnBody>({
  body,
  ...request
}: Omit<
  Parameters<typeof readChatStream>[0],
  "body" | "lastEventId" | "method" | "path"
> & { readonly body: ServableBody<TBody> & TBody }): Promise<
  Result<StreamEnd, StreamBreak>
> =>
  await readChatStream({
    ...request,
    body: chatTurnBodyFor(body, request.source.requestFields),
    method: "POST",
    path: "/v1/chat",
  });

/** A message the member said, which the server starts a turn with or queues. */
export type SaidMessage = Omit<
  Parameters<typeof chatSendBody>[0],
  "expectedThread" | "messageId" | "runId" | "runTarget" | "shownPlace"
>;

/**
 * The command of a message, sent or queued: the same said on either way is one
 * command, and adds one message, whose id is the command's.
 */
export const sayMessage = async (
  said: SaidMessage,
  { commands, newId }: { commands: ChatCommandLedger; newId: string },
) =>
  (
    await sayCommand({
      // What the phone holds of the thread may change between two tries.
      bodyUnder: (ids) =>
        chatSendBody({
          ...said,
          ...ids,
          expectedThread: CHAT_THREAD_EXPECTATION.new,
        }),
      commands,
      newId,
      noIds: { messageId: "", runId: "" },
    })
  ).map((command) => {
    command.showsAs([command.id]);
    return command;
  });

/**
 * Sends one message, with any files attached to it, and streams the answer to
 * it. A lost response is sent again under the id of the message's command,
 * wherever that try would run, and a replay of an earlier attempt names that
 * attempt's turn.
 */
export const sendChatMessage = async ({
  commands,
  expectedThread,
  fetch,
  newMessageId,
  onEvent,
  onMessageId,
  onQueued,
  onTurn,
  runId,
  runTarget,
  shownPlace,
  signal,
  source,
  wait,
  ...said
}: SaidMessage & {
  readonly commands: ChatCommandLedger;
  readonly expectedThread: ChatThreadExpectation;
  readonly fetch: StreamFetch;
  /** The message's id, unless this is another try of an earlier send. */
  readonly newMessageId: string;
  readonly onEvent: (event: ChatEvent) => void;
  /** The id the message goes out under, before it does. */
  readonly onMessageId: (messageId: string) => void;
  readonly onQueued?: () => void;
  readonly onTurn: (turnId: string) => void;
  readonly runId: string;
  readonly runTarget?: ChatRunTarget | undefined;
  readonly shownPlace?: ChatRunPlace | undefined;
  readonly signal: AbortSignal;
  readonly source: AccessTokenSource;
  readonly wait?: HedgeWait | undefined;
}): Promise<Result<StreamEnd, StreamBreak>> => {
  const command = await sayMessage(said, { commands, newId: newMessageId });
  if (Result.isError(command)) {
    return Result.err({ ...command.error, lastEventId: undefined });
  }
  const { id: messageId } = command.value;
  onMessageId(messageId);
  const ended = await postChatTurn({
    body: chatSendBody({
      ...said,
      expectedThread,
      messageId,
      runId,
      runTarget,
      shownPlace,
    }),
    command: command.value,
    fetch,
    onEvent,
    onTurn,
    signal,
    source,
    wait,
  });
  if (Result.isOk(ended) && ended.value.queued) {
    onQueued?.();
  }
  return ended;
};

/**
 * Answers what a paused turn waits for and streams the answer's run, as a
 * send does: the server names the new turn before any event, and another try
 * of the same answer is the same command.
 */
export const continueChatTurn = async ({
  commands,
  fetch,
  newCommandId,
  onEvent,
  onTurn,
  runId,
  signal,
  source,
  ...said
}: Omit<Parameters<typeof chatContinueBody>[0], "runId"> & {
  readonly commands: ChatCommandLedger;
  readonly fetch: StreamFetch;
  /** The command's id, unless this is another try of an earlier answer. */
  readonly newCommandId: string;
  readonly onEvent: (event: ChatEvent) => void;
  readonly onTurn: (turnId: string) => void;
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly source: AccessTokenSource;
}): Promise<Result<StreamEnd, StreamBreak>> => {
  const { messageId, parts, resume } = said.continuation;
  const command = await sayCommand({
    bodyUnder: (ids) => chatContinueBody({ ...said, ...ids }),
    commands,
    newId: newCommandId,
    noIds: { runId: "" },
  });
  if (Result.isError(command)) {
    return Result.err({ ...command.error, lastEventId: undefined });
  }
  command.value.showsAs(answeredChatCalls({ id: messageId, parts }));
  return await postChatTurn({
    body: chatContinueBody({ ...said, runId }),
    command: command.value,
    fetch,
    onEvent,
    onTurn,
    resumed: new Set(resume.map(({ interruptId }) => interruptId)),
    signal,
    source,
  });
};

/** Answers the thread's latest message again and streams the new answer, as a send does. */
export const regenerateChatTurn = async ({
  anonymized,
  fetch,
  matterId,
  onEvent,
  onTurn,
  retry,
  runId,
  shownPlace,
  signal,
  source,
  threadId,
}: {
  readonly anonymized: boolean;
  readonly fetch: StreamFetch;
  readonly matterId: string | undefined;
  readonly onEvent: (event: ChatEvent) => void;
  readonly onTurn: (turnId: string) => void;
  readonly retry: ChatRetry;
  readonly runId: string;
  readonly shownPlace?: ChatRunPlace | undefined;
  readonly signal: AbortSignal;
  readonly source: AccessTokenSource;
  readonly threadId: string;
}): Promise<Result<StreamEnd, StreamBreak>> =>
  await postChatTurn({
    body: chatRegenerateBody({
      anonymized,
      matterId,
      retry,
      runId,
      shownPlace,
      threadId,
    }),
    fetch,
    onEvent,
    onTurn,
    signal,
    source,
  });

/** Sends the edit of a stored message and streams the new answer, as a send does. */
export const editChatTurn = async ({
  anonymized,
  fetch,
  matterId,
  messageId,
  onEvent,
  onTurn,
  parts,
  runId,
  shownPlace,
  signal,
  source,
  threadId,
}: {
  readonly anonymized: boolean;
  readonly fetch: StreamFetch;
  readonly matterId: string | undefined;
  readonly messageId: string;
  readonly onEvent: (event: ChatEvent) => void;
  readonly onTurn: (turnId: string) => void;
  readonly parts: readonly unknown[];
  readonly runId: string;
  readonly shownPlace?: ChatRunPlace | undefined;
  readonly signal: AbortSignal;
  readonly source: AccessTokenSource;
  readonly threadId: string;
}): Promise<Result<StreamEnd, StreamBreak>> =>
  await postChatTurn({
    body: chatEditBody({
      anonymized,
      matterId,
      messageId,
      parts,
      runId,
      shownPlace,
      threadId,
    }),
    fetch,
    onEvent,
    onTurn,
    signal,
    source,
  });

/**
 * Rejoins a running turn. With `lastEventId` it picks up after that event;
 * without, it replays the turn from its start.
 */
export const joinChatTurn = async ({
  fetch,
  lastEventId,
  matterId,
  onEvent,
  signal,
  source,
  threadId,
  turnId,
}: {
  readonly fetch: StreamFetch;
  readonly lastEventId: string | undefined;
  readonly matterId: string | undefined;
  readonly onEvent: (event: ChatEvent) => void;
  readonly signal: AbortSignal;
  readonly source: AccessTokenSource;
  readonly threadId: string;
  readonly turnId: string;
}): Promise<Result<StreamEnd, StreamBreak>> =>
  await readChatStream({
    fetch,
    lastEventId: lastEventId ?? "-1",
    method: "GET",
    onEvent,
    path: `${turnPath(threadId, turnId)}/join${scopeQuery(matterId)}`,
    signal,
    source,
  });

const turnProbeSchema = v.variant("type", [
  v.object({ type: v.literal("preparing") }),
  v.object({ type: v.literal("running") }),
  v.object({ type: v.literal("transcript") }),
]);

/**
 * Where a turn stands on the server: still being prepared, running (so it
 * can be joined), or over, its answer stored in the thread.
 */
type TurnProbe = v.InferOutput<typeof turnProbeSchema>["type"];

export const probeChatTurn = async ({
  fetch,
  matterId,
  source,
  threadId,
  turnId,
}: {
  readonly fetch: Fetch;
  readonly matterId: string | undefined;
  readonly source: AccessTokenSource;
  readonly threadId: string;
  readonly turnId: string;
}): Promise<Result<TurnProbe, ApiError>> =>
  await Result.gen(async function* () {
    const probe = yield* Result.await(
      requestApi({
        fetch,
        path: `${turnPath(threadId, turnId)}/resume${scopeQuery(matterId)}`,
        schema: turnProbeSchema,
        source,
      }),
    );
    return Result.ok(probe.type);
  });

const steerAnswerSchema = v.object({ steer: chatLocalRunSteerOutcomeSchema });

const requestAnswerSchema = v.object({
  outcome: chatLocalRunRequestAnswerOutcomeSchema,
});

/**
 * Answers what the run of a turn running on the person's computer asked,
 * beside the turn: `answered` once it is on its way (the turn's stream then
 * says the run took it), or why it could not reach the run.
 */
export const answerChatTurnRequest = async ({
  answer,
  fetch,
  requestId,
  source,
  threadId,
  turnId,
}: {
  readonly answer: ChatLocalRunRequestAnswer;
  readonly fetch: Fetch;
  readonly requestId: string;
  readonly source: AccessTokenSource;
  readonly threadId: string;
  readonly turnId: string;
}): Promise<Result<ChatLocalRunRequestAnswerOutcome, ApiError>> =>
  await Result.gen(async function* () {
    const answered = yield* Result.await(
      requestApi({
        fetch,
        path: `${turnPath(threadId, turnId)}/requests/${requestId}/answer`,
        body: { answer },
        schema: requestAnswerSchema,
        source,
      }),
    );
    return Result.ok(answered.outcome);
  });

/**
 * Hands a message to a turn running on the person's computer, without
 * stopping it: `queued` once the computer was handed it (the turn's stream
 * then says whether the agent took it), or `refused` with why.
 */
export const steerChatTurn = async ({
  fetch,
  inputId,
  messageSource,
  source,
  text,
  threadId,
  turnId,
}: {
  readonly fetch: Fetch;
  readonly inputId: string;
  /** Where the message comes from; a queued one names the revision read. */
  readonly messageSource: ChatLocalRunSteerSource;
  readonly source: AccessTokenSource;
  readonly text: string;
  readonly threadId: string;
  readonly turnId: string;
}): Promise<Result<ChatLocalRunSteerOutcome, ApiError>> =>
  await Result.gen(async function* () {
    const body = {
      inputId,
      text,
      source: messageSource,
    } satisfies ChatLocalRunSteerRequest;
    const answered = yield* Result.await(
      requestApi({
        fetch,
        path: `${turnPath(threadId, turnId)}/steer`,
        body,
        schema: steerAnswerSchema,
        source,
      }),
    );
    return Result.ok(answered.steer);
  });

/**
 * Asks the server to stop a turn; the stream then ends with the run stopped.
 * An answer that never arrived is asked for again, at most
 * `CHAT_COMMAND_MAX_RETRIES` times, as the web asks: a stop names its turn,
 * so asking again can stop only that turn.
 */
export const cancelChatTurn = async ({
  fetch,
  source,
  threadId,
  turnId,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly threadId: string;
  readonly turnId: string;
}): Promise<Result<void, ApiError>> => {
  const session = source.session();
  if (session === undefined) {
    return Result.err(
      new SignedOutError({ message: "The session is no longer current" }),
    );
  }
  const url = `${session.serverUrl}${turnPath(threadId, turnId)}/cancel`;
  return await withAccessToken(source, async (token) => {
    const ask = async () =>
      await Result.tryPromise({
        try: async () =>
          await fetchWithTimeout(fetch, url, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          }),
        catch: (cause) =>
          new ApiRequestError({
            message: `The request to ${url} failed`,
            cause,
          }),
      });
    let answered = await ask();
    for (
      let retry = 0;
      retry < CHAT_COMMAND_MAX_RETRIES && Result.isError(answered);
      retry += 1
    ) {
      answered = await ask();
    }
    if (Result.isError(answered)) {
      return Result.err(answered.error);
    }
    const { ok, status } = answered.value;
    return ok
      ? Result.ok(undefined)
      : Result.err(
          new ApiRequestError({
            message: `The request to ${url} responded ${status}`,
            status,
          }),
        );
  });
};
