import { panic, Result, TaggedError } from "better-result";

import { endedApprovedCallOutput } from "@stll/api-contract/chat-approved-call";
import type {
  ApprovedCallStart,
  EndedApprovedCallOutput,
} from "@stll/api-contract/chat-approved-call";
import { isDeclinedChatToolCall } from "@stll/api-contract/chat-declined-call";
import {
  isApprovedClientCallAwaitingResult,
  memberWaitsOf,
} from "@stll/api-contract/chat-member-wait";
import { pushEach } from "@stll/collections";

import {
  cancelPendingChatToolCalls,
  continueStoredChatPart,
  failedToolCall,
  isChatPart,
} from "@/api/handlers/chat/chat-message-parts";
import type { AwaitingUserInteraction } from "@/api/handlers/chat/chat-message-parts";
import type {
  ChatMessage,
  ChatPart,
  ChatTurnOutcome,
  PersistableChatMessage,
} from "@/api/handlers/chat/types";
import type { ChatTurnStatus } from "@/api/lib/chat/turn-status";
import { isRecord } from "@/api/lib/type-guards";

type ToolCallPart = Extract<ChatPart, { type: "tool-call" }>;
export type ToolCallState = ToolCallPart["state"];
type OutcomeType = ChatTurnOutcome["type"];

/**
 * The parts these rules read. Every stored `ChatPart` is one; so is a tool
 * call read back over the API, whose tool name the typed part union cannot
 * know in advance.
 */
export type SettlementPart =
  | ChatPart
  | {
      type: "tool-call";
      id: string;
      state: ToolCallState;
      approval?: { approved?: boolean };
    };

type SettlementToolCall = Extract<SettlementPart, { type: "tool-call" }>;

/**
 * Tool-call states a client can still answer from a reloaded thread: an
 * approval prompt, or a client-executed call whose input is complete and whose
 * result the client posts back. An approved client-executed call still owed
 * its result is answerable too (`isClientAnswerableToolCall`).
 */
const CLIENT_ANSWERABLE_TOOL_CALL_STATE = {
  "approval-requested": true,
  "approval-responded": false,
  "awaiting-input": false,
  complete: false,
  error: false,
  "input-complete": true,
  "input-streaming": false,
} as const satisfies Record<ToolCallState, boolean>;

export const isClientAnswerableToolCall = (part: SettlementToolCall): boolean =>
  CLIENT_ANSWERABLE_TOOL_CALL_STATE[part.state] ||
  isApprovedClientCallAwaitingResult(part);

/**
 * Which open tool calls a run may leave on its message once its turn ends
 * that way. A completed turn leaves none. A turn awaiting the user leaves
 * what the user can answer. A turn that stopped early may stop on any call,
 * an approved one that was running included; its stored message keeps none
 * open (`closeStoppedCalls`, `findUnsettledStoredToolCalls`).
 */
const OPEN_CALL_ALLOWED = {
  none: () => false,
  "client-answerable": isClientAnswerableToolCall,
  stopped: () => true,
} as const satisfies Record<string, (part: SettlementToolCall) => boolean>;

type OpenCallPolicy = keyof typeof OPEN_CALL_ALLOWED;

const OUTCOME_POLICY = {
  "awaiting-user": "client-answerable",
  cancelled: "stopped",
  completed: "none",
  failed: "stopped",
  interrupted: "stopped",
  // The budget ends the loop at a step boundary, after every call of the
  // step has its result.
  paused: "none",
} as const satisfies Record<OutcomeType, OpenCallPolicy>;

type StoppedOutcomeType = {
  [TType in OutcomeType]: (typeof OUTCOME_POLICY)[TType] extends "stopped"
    ? TType
    : never;
}[OutcomeType];

/**
 * An outcome that ended the run wherever it was: a failure, a dropped
 * connection, a deadline, or the user's stop. The message keeps the tool
 * input streamed so far, and its stored form closes every call that can no
 * longer run or be answered (`closeStoppedCalls`): no later turn runs it or
 * asks about it again.
 */
export type StoppedOutcome = Extract<
  ChatTurnOutcome,
  { type: StoppedOutcomeType }
>;

export const isStoppedOutcome = (
  outcome: ChatTurnOutcome,
): outcome is StoppedOutcome => OUTCOME_POLICY[outcome.type] === "stopped";

/**
 * The stopped outcomes that are turn data, not an error: the live stream ends
 * them as a cancelled run, where a failure ends as a run error.
 */
export const CUT_SHORT_OUTCOME = {
  "awaiting-user": false,
  cancelled: true,
  completed: false,
  failed: false,
  interrupted: true,
  paused: false,
} as const satisfies Record<OutcomeType, boolean>;

type CutShortOutcomeType = {
  [TType in OutcomeType]: (typeof CUT_SHORT_OUTCOME)[TType] extends true
    ? TType
    : never;
}[OutcomeType];

export type CutShortOutcome = Extract<
  ChatTurnOutcome,
  { type: CutShortOutcomeType }
>;

/**
 * The status a turn's row settles as for each outcome its message stores. A
 * paused turn owes nothing and runs nothing, so its row is completed; the
 * message carries the pause.
 */
export const CHAT_TURN_STATUS_OF_OUTCOME = {
  "awaiting-user": "awaiting-user",
  cancelled: "cancelled",
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  paused: "completed",
} as const satisfies Record<OutcomeType, ChatTurnStatus>;

const SETTLED_TOOL_CALL_STATE = {
  "approval-requested": false,
  "approval-responded": false,
  "awaiting-input": false,
  complete: true,
  error: true,
  "input-complete": false,
  "input-streaming": false,
} as const satisfies Record<ToolCallState, boolean>;

/** A call is settled once its result or error is stored, or its approval was
 *  declined (a thread stored before declined calls settled as errors keeps
 *  them `approval-responded`). */
const isSettledToolCall = (part: SettlementToolCall): boolean =>
  SETTLED_TOOL_CALL_STATE[part.state] || isDeclinedChatToolCall(part);

export type UnsettledToolCall = {
  state: ToolCallState;
  toolCallId: string;
};

const findUnsettled = (
  policy: OpenCallPolicy,
  parts: readonly SettlementPart[],
): UnsettledToolCall[] =>
  parts.flatMap((part) =>
    part.type === "tool-call" &&
    !isSettledToolCall(part) &&
    !OPEN_CALL_ALLOWED[policy](part)
      ? [{ state: part.state, toolCallId: part.id }]
      : [],
  );

/**
 * The tool calls on a turn's terminal assistant message, as the run produced
 * it, that the way the turn ended does not allow to stay open. Empty for a
 * sound turn.
 */
export const findUnsettledToolCallsForOutcome = ({
  outcome,
  parts,
}: {
  outcome: OutcomeType;
  parts: readonly SettlementPart[];
}): UnsettledToolCall[] => findUnsettled(OUTCOME_POLICY[outcome], parts);

/**
 * The tool calls a stored message holds open that the way its turn ended does
 * not allow: what `findUnsettledToolCallsForOutcome` allows, less what
 * settlement closes. A stopped turn's stored message keeps none. Empty for a
 * sound stored thread.
 */
export const findUnsettledStoredToolCalls = ({
  outcome,
  parts,
}: {
  outcome: OutcomeType;
  parts: readonly SettlementPart[];
}): UnsettledToolCall[] => {
  const policy = OUTCOME_POLICY[outcome];
  return findUnsettled(policy === "stopped" ? "none" : policy, parts);
};

/**
 * The approvals whose calls a settling run knows never started: the ones its
 * continuation's member answered, while its production never began. Any
 * other approved call without its result may have run.
 */
export type UnstartedApprovals = ReadonlySet<string>;

/** A run that knows of no approved call that never started. */
export const NO_UNSTARTED_APPROVALS: ReadonlySet<string> = new Set();

const hasStoredResult = (
  call: ToolCallPart,
  parts: readonly ChatPart[],
): boolean =>
  ("output" in call && call.output !== undefined) ||
  parts.some(
    (part) =>
      part.type === "tool-result" &&
      part.toolCallId === call.id &&
      part.state !== "streaming",
  );

const isApprovedWithoutResult = (
  part: ToolCallPart,
  parts: readonly ChatPart[],
): boolean =>
  part.state === "approval-responded" &&
  "approval" in part &&
  part.approval.approved === true &&
  !hasStoredResult(part, parts);

/** Whether `part`, an approved call without its result, could have started. */
const approvedCallStart = (
  part: ToolCallPart,
  unstarted: UnstartedApprovals,
): ApprovedCallStart =>
  "approval" in part && unstarted.has(part.approval.id)
    ? "not-started"
    : "may-have-started";

/** The call as stored once its run ended: how it stands
 *  (`EndedApprovedCallOutput`). Each tool types its own output, so the part
 *  is checked, not asserted. */
const unfinishedCall = (
  part: ToolCallPart,
  output: EndedApprovedCallOutput,
): ChatPart => {
  const candidate: unknown = {
    ...part,
    output,
    state: "error",
  };
  return isChatPart(candidate)
    ? candidate
    : panic("An unfinished tool call must remain a valid chat part");
};

/** A call nobody answered, closed as an error. It keeps its arguments and
 *  input, and no approval anyone could still decide. */
const unansweredCall = (part: ToolCallPart): ChatPart => {
  const candidate: unknown = {
    ...Object.fromEntries(
      Object.entries(part).filter(([field]) => field !== "approval"),
    ),
    output: { error: UNRESOLVED_CALL_ERROR },
    state: "error",
  };
  return isChatPart(candidate)
    ? candidate
    : panic("A closed tool call must remain a valid chat part");
};

/** The stored result that closes a call with an error. */
export const errorToolResult = (
  toolCallId: string,
  error: string,
): Extract<ChatPart, { type: "tool-result" }> => ({
  content: JSON.stringify({ error }),
  error,
  state: "error",
  toolCallId,
  type: "tool-result",
});

/** What the model sees for a call whose turn ended before a result was
 *  stored: a cancelled clarification the user typed past, an approval never
 *  answered, or a client call cut off by a stop. */
export const UNRESOLVED_CALL_ERROR =
  "This call never returned a result: its turn ended before one was stored.";

/**
 * Which unresolved states need an explicit closing result before context
 * selection and provider-history validation. The v1 engine ignores older
 * execution batches, but those earlier boundaries still need a balanced
 * transcript with the stored call's outcome. An approval decision is answered by the
 * engine itself (a denial) or already closed by `settleOpenToolCallsForOutcome`
 * (an approval without its result). A call whose input never completed is not
 * handed to the engine at all.
 */
const CALL_NEEDS_CLOSING_RESULT = {
  "approval-requested": true,
  "approval-responded": false,
  "awaiting-input": false,
  complete: false,
  error: true,
  "input-complete": true,
  "input-streaming": false,
} as const satisfies Record<ToolCallState, boolean>;

/**
 * Close unresolved calls on a message the run does not resume. Such a call
 * belongs to a turn that already ended, so nobody can answer it any more.
 * Keep its explicit outcome for the context and provider-history boundaries,
 * before the SDK's own request-local orphan cleanup.
 *
 * Each closing result joins its step's results: before the first stored
 * result after its call, or at the end of the message. The engine ends a
 * model message at a result, so a result right after its call would split
 * the step's calls into two model messages.
 */
const closeUnresolvedCallsForHistory = (
  parts: readonly ChatPart[],
): ChatPart[] => {
  const closed: ChatPart[] = [];
  let stepResults: ChatPart[] = [];
  for (const part of parts) {
    if (part.type === "tool-result") {
      pushEach(closed, stepResults);
      stepResults = [];
    }
    closed.push(part);
    if (
      part.type !== "tool-call" ||
      hasStoredResult(part, parts) ||
      !CALL_NEEDS_CLOSING_RESULT[part.state]
    ) {
      continue;
    }
    stepResults.push(errorToolResult(part.id, UNRESOLVED_CALL_ERROR));
  }
  pushEach(closed, stepResults);
  return closed;
};

/**
 * The calls a turn that ran to its end left open: nothing answered them and
 * nobody can any more, however the model's last response finished. An
 * approved call is not one of them, since it may have run
 * (`settleOpenToolCallsForOutcome`).
 */
export const findCallsLeftOpen = ({
  outcome,
  parts,
}: {
  outcome: OutcomeType;
  parts: readonly ChatPart[];
}): ToolCallPart[] =>
  OUTCOME_POLICY[outcome] === "none"
    ? parts.filter(
        (part): part is ToolCallPart =>
          part.type === "tool-call" &&
          part.state !== "approval-responded" &&
          !isSettledToolCall(part) &&
          !hasStoredResult(part, parts),
      )
    : [];

/**
 * `parts` with each of those calls closed as an error, in the shape a call
 * the output limit cut off is stored in. Their results go at the end of the
 * message, where the engine stores the results of a step.
 */
export const closeCallsLeftOpen = ({
  outcome,
  parts,
}: {
  outcome: OutcomeType;
  parts: readonly ChatPart[];
}): ChatPart[] => {
  const left = new Set(
    findCallsLeftOpen({ outcome, parts }).map(({ id }) => id),
  );
  return [
    ...parts.map((part) =>
      part.type === "tool-call" && left.has(part.id)
        ? continueStoredChatPart(part, unansweredCall(part))
        : part,
    ),
    ...[...left].map((id) => errorToolResult(id, UNRESOLVED_CALL_ERROR)),
  ];
};

/**
 * Close the calls a turn left without a result once it ended some way other
 * than waiting on the user. A turn that ran to its end keeps no call open
 * (`closeCallsLeftOpen`). An approved call the run may have executed is
 * stored as unfinished, with an unknown outcome; one in `unstarted` as never
 * run (`CHAT_APPROVED_CALL_ENDED_ERROR`). A turn waiting on the user keeps
 * them: the engine holds an approved call back until every approval in its
 * step is answered.
 */
export const settleOpenToolCallsForOutcome = ({
  outcome,
  parts,
  unstarted,
}: {
  outcome: OutcomeType;
  parts: readonly ChatPart[];
  unstarted: UnstartedApprovals;
}): ChatPart[] => {
  if (OUTCOME_POLICY[outcome] === "client-answerable") {
    return [...parts];
  }
  return closeCallsLeftOpen({ outcome, parts }).flatMap((part): ChatPart[] => {
    if (part.type !== "tool-call" || !isApprovedWithoutResult(part, parts)) {
      return [part];
    }
    const output = endedApprovedCallOutput(approvedCallStart(part, unstarted));
    return [
      continueStoredChatPart(part, unfinishedCall(part, output)),
      errorToolResult(part.id, output.error),
    ];
  });
};

/** What the stored thread says of a call whose record failed its checks. */
export const REFUSED_CALL_ERROR =
  "This call's record could not be stored. It may have taken effect.";

/**
 * `parts` with one call closed as an error: it keeps its arguments as the
 * model sent them, and one error result answers it, where its first result
 * was or at the end of the message.
 */
export const closeRefusedCall = (
  parts: readonly ChatPart[],
  toolCallId: string,
): ChatPart[] => {
  const result = errorToolResult(toolCallId, REFUSED_CALL_ERROR);
  const isItsResult = (part: ChatPart) =>
    part.type === "tool-result" && part.toolCallId === toolCallId;
  const answeredAt = parts.findIndex(isItsResult);
  const closed = parts.flatMap((part, index): ChatPart[] => {
    if (part.type === "tool-call" && part.id === toolCallId) {
      return [
        continueStoredChatPart(
          part,
          failedToolCall(part, { error: REFUSED_CALL_ERROR }),
        ),
      ];
    }
    if (!isItsResult(part)) {
      return [part];
    }
    return index === answeredAt ? [result] : [];
  });
  return answeredAt === -1 ? [...closed, result] : closed;
};

/**
 * A stopped turn's message as stored: a call whose input or answer never
 * arrived is closed as an error, an approval nobody answered as declined
 * (`cancelPendingChatToolCalls`), and an approved call without its result as
 * unfinished.
 */
export const closeStoppedCalls = <TMessage extends PersistableChatMessage>(
  message: TMessage,
  unstarted: UnstartedApprovals,
): TMessage => {
  const closed = cancelPendingChatToolCalls(message);
  return {
    ...message,
    parts: settleOpenToolCallsForOutcome({
      outcome: "interrupted",
      parts: closed.parts,
      unstarted,
    }),
  };
};

/**
 * The interaction a run that ended waits on: the first call its message holds
 * open for the user among the interrupts the run handed out. The engine hands
 * one out only for a call that needs approval or that no server `execute`
 * runs, and only once its step is done, so a server call whose input
 * completed but which never ran, or an approval the run was cut off before
 * announcing, never waits on the user.
 */
export const findHandedOutInteraction = ({
  interruptToolCallIds,
  message,
}: {
  interruptToolCallIds: ReadonlySet<string>;
  message: Pick<ChatMessage, "parts" | "role"> | null;
}): AwaitingUserInteraction | null =>
  memberWaitsOf(message).find(({ toolCallId }) =>
    interruptToolCallIds.has(toolCallId),
  ) ?? null;

/** What the engine is handed as the arguments of a call whose input never
 *  completed: no input at all. */
const NO_INPUT_ARGUMENTS = "{}";

const isJsonObjectText = (text: string): boolean => {
  const parsed = Result.try((): unknown => JSON.parse(text));
  return Result.isOk(parsed) && isRecord(parsed.value);
};

/**
 * A call as the engine is handed it: a complete call's arguments are its
 * input, a JSON object. A call cut off while its input streamed keeps the
 * text that had arrived (nothing, or the start of an object), which no
 * provider takes as a call's arguments, so the engine is handed it with no
 * input; its closing result says it never ran.
 */
const withEngineArguments = (part: ChatPart): ChatPart =>
  part.type === "tool-call" && !isJsonObjectText(part.arguments)
    ? { ...part, arguments: NO_INPUT_ARGUMENTS }
    : part;

/** Whether a call is closed as failed: its outcome stands, and nothing runs
 *  or answers it any more. */
export const isFailedCall = (part: ChatPart): boolean =>
  part.type === "tool-call" && part.state === "error";

/**
 * The history a run hands the engine. Only the message a continuation resumes
 * may hold open calls for this run to execute or the client to answer, and
 * those keep their arguments; its failed calls are closed like any other. An
 * open call anywhere else belongs to a turn that already ended. The results
 * that close those calls exist only for the engine: the client-visible
 * stream presents every earlier message as stored (`presentStoredHistory`).
 */
export const settleHistoryForRun = ({
  messages,
  resumedMessageId,
}: {
  messages: readonly ChatMessage[];
  resumedMessageId: string | undefined;
}): ChatMessage[] =>
  messages.map((message) => {
    if (message.role !== "assistant") {
      return message;
    }
    // Any other stored message's turn ended: whoever ran it may have started
    // its approved calls.
    const parts =
      message.id === resumedMessageId
        ? message.parts.map((part) =>
            isFailedCall(part) ? withEngineArguments(part) : part,
          )
        : closeUnresolvedCallsForHistory(
            settleOpenToolCallsForOutcome({
              outcome: "interrupted",
              parts: message.parts,
              unstarted: NO_UNSTARTED_APPROVALS,
            }),
          ).map(withEngineArguments);
    const settled =
      parts.length !== message.parts.length ||
      parts.some((part, index) => part !== message.parts[index]);
    return settled ? { ...message, parts } : message;
  });

export type DroppedParts = {
  droppedToolCallIds: string[];
  partCountDrop: number;
};

/**
 * What a continuation's stored message lost from the message it continued. A
 * continuation adds to that message and settles its calls in place, so every
 * earlier tool call is still there and the message never gets shorter. Null
 * when nothing was lost.
 */
export const findDroppedParts = ({
  continued,
  stored,
}: {
  continued: readonly SettlementPart[];
  stored: readonly SettlementPart[];
}): DroppedParts | null => {
  const storedToolCallIds = new Set(
    stored.flatMap((part) => (part.type === "tool-call" ? [part.id] : [])),
  );
  const droppedToolCallIds = continued.flatMap((part) =>
    part.type === "tool-call" && !storedToolCallIds.has(part.id)
      ? [part.id]
      : [],
  );
  const partCountDrop = Math.max(0, continued.length - stored.length);
  return droppedToolCallIds.length === 0 && partCountDrop === 0
    ? null
    : { droppedToolCallIds, partCountDrop };
};

/** Reported, never thrown: a settled turn stored a tool call without its
 *  final disposition. */
/** A run produced a tool call, or a result, that fails the checks every stored
 *  one meets. The call is stored closed as an error, and the turn settles. */
export class ChatTurnRefusedToolCallError extends TaggedError(
  "ChatTurnRefusedToolCallError",
)<{ message: string; cause: unknown }> {}

export class ChatTurnUnsettledToolCallError extends TaggedError(
  "ChatTurnUnsettledToolCallError",
)<{
  message: string;
}> {}

/** Reported, never thrown: a continuation stored its message without parts
 *  the message already had. */
export class ChatTurnDroppedPartsError extends TaggedError(
  "ChatTurnDroppedPartsError",
)<{
  message: string;
}> {}
