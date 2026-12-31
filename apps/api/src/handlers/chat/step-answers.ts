// Where a provider request answers each tool call: right after the step that
// made it. Pure over message parts, with no app environment behind it, so the
// scripts that read chat messages can import it.

import {
  modelMessageToUIMessage,
  uiMessageToModelMessages,
} from "@tanstack/ai";

import { toolCallStepOf } from "@stll/api-contract/chat-tool-call-step";

import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";

type ToolCallPart = Extract<ChatPart, { type: "tool-call" }>;
type ToolResultPart = Extract<ChatPart, { type: "tool-result" }>;

/**
 * The answer the SDK gives a call that holds no result part (a denial, an
 * approval still to run, an output kept on the call), read from the SDK's
 * own conversion so it stays byte for byte what the SDK sends. Undefined when
 * the SDK gives the call no answer.
 */
const trailingAnswerOf = (call: ToolCallPart): ToolResultPart | undefined => {
  const answer = uiMessageToModelMessages({
    id: call.id,
    parts: [call],
    role: "assistant",
  }).find(
    (message) => message.role === "tool" && message.toolCallId === call.id,
  );
  if (answer === undefined || typeof answer.content !== "string") {
    return undefined;
  }
  return modelMessageToUIMessage(answer, call.id).parts.find(
    (part) => part.type === "tool-result",
  );
};

const carriesApproval = (part: ChatPart | undefined): boolean =>
  part?.type === "tool-call" && "approval" in part;

const stepOf = (call: ToolCallPart): string | undefined =>
  toolCallStepOf("metadata" in call ? call.metadata : undefined);

/**
 * Whether `part` is a call of the same step as `call`. Two calls in a row
 * belong to different steps when they name different ones; calls stored
 * before steps were recorded name none, and read as one step.
 */
const callOfSameStep = (
  call: ToolCallPart,
  part: ChatPart | undefined,
): boolean => part?.type === "tool-call" && stepOf(part) === stepOf(call);

/** Whether the run goes on from the message, or the message has ended. */
type MessageProgress = "continued" | "ended";

/**
 * Where the results of a step begin: `callsEnd`, right after its calls, or
 * past the text the model wrote after them. The text is the step's own when a
 * result of the step is stored behind it, or when it ends a message the run
 * continues, whose last step still waits for its answers. Any other text may
 * be a later step's, so the results stay ahead of it.
 */
const resultsStartOf = (
  parts: readonly ChatPart[],
  call: ToolCallPart,
  callsEnd: number,
  progress: MessageProgress,
): number => {
  let index = callsEnd;
  while (parts[index]?.type === "text" || parts[index]?.type === "thinking") {
    index += 1;
  }
  const result = parts[index];
  if (result === undefined) {
    return progress === "continued" ? index : callsEnd;
  }
  return result.type === "tool-result" &&
    parts
      .slice(0, callsEnd)
      .some(
        (part) =>
          part.type === "tool-call" &&
          part.id === result.toolCallId &&
          callOfSameStep(call, part),
      )
    ? index
    : callsEnd;
};

/**
 * Where the answer to `call`, at `callIndex`, belongs: among its step's
 * results (`resultsStartOf`), which follow the step's calls (the calls in a
 * row that name its step, `callOfSameStep`). The request that
 * answered the call sent the step's results stored by then, and after them,
 * in call order, the answers to the step's approvals; an approved call's
 * result is stored later, in place of its answer. So the answer goes before
 * the first stored result of an approval call made after it, else after the
 * step's results: `parts.length` when the step ends the message.
 */
const answerIndexInStep = (
  parts: readonly ChatPart[],
  call: ToolCallPart,
  callIndex: number,
  progress: MessageProgress,
): number => {
  let end = callIndex + 1;
  while (callOfSameStep(call, parts[end])) {
    end += 1;
  }
  const resultsStart = resultsStartOf(parts, call, end, progress);
  end = resultsStart;
  while (parts[end]?.type === "tool-result") {
    end += 1;
  }
  for (let index = resultsStart; index < end; index += 1) {
    const result = parts[index];
    const answered =
      result?.type === "tool-result"
        ? parts.findIndex(
            (part) =>
              part.type === "tool-call" && part.id === result.toolCallId,
          )
        : -1;
    if (answered > callIndex && carriesApproval(parts[answered])) {
      return index;
    }
  }
  return end;
};

/**
 * `parts` with one result for each call: a finished one before an error, and
 * the first of either. Returns the input when every call has one at most.
 */
const withOneResultPerCall = (
  parts: readonly ChatPart[],
): readonly ChatPart[] => {
  const chosen = new Map<string, ToolResultPart>();
  for (const part of parts) {
    if (part.type !== "tool-result" || part.state === "streaming") {
      continue;
    }
    const earlier = chosen.get(part.toolCallId);
    if (
      earlier === undefined ||
      (earlier.state === "error" && part.state === "complete")
    ) {
      chosen.set(part.toolCallId, part);
    }
  }
  const kept = parts.filter(
    (part) =>
      part.type !== "tool-result" ||
      part.state === "streaming" ||
      chosen.get(part.toolCallId) === part,
  );
  return kept.length === parts.length ? parts : kept;
};

/**
 * Whether the result at `resultIndex` comes after the model message of its
 * call at `callIndex` was answered. The SDK ends a model message at a result,
 * so any other part behind one begins the next; so does a call of another
 * step.
 */
const isOutsideItsStep = (
  parts: readonly ChatPart[],
  call: ToolCallPart,
  callIndex: number,
  resultIndex: number,
): boolean => {
  if (resultIndex < callIndex) {
    return true;
  }
  const between = parts.slice(callIndex + 1, resultIndex);
  const firstResult = between.findIndex((part) => part.type === "tool-result");
  return between.some(
    (part, index) =>
      (part.type === "tool-call" && !callOfSameStep(call, part)) ||
      (part.type !== "tool-result" &&
        firstResult !== -1 &&
        index > firstResult),
  );
};

/**
 * `parts` with every result among its own step's. Moving one can part another
 * from its call, so this goes on until none is outside its step. A moved
 * result stays right behind its run of calls, so each moves once at most and
 * the number of results bounds the passes; an order still open after them is
 * refused and logged where the request's transcript is closed.
 */
const withResultsInTheirStep = (
  inputParts: readonly ChatPart[],
  progress: MessageProgress,
): readonly ChatPart[] => {
  let parts = inputParts;
  const results = inputParts.filter((part) => part.type === "tool-result");
  for (let pass = 0; pass <= results.length; pass += 1) {
    const before = parts;
    for (const result of before) {
      if (result.type !== "tool-result") {
        continue;
      }
      const callIndex = parts.findIndex(
        (part) => part.type === "tool-call" && part.id === result.toolCallId,
      );
      const call = parts[callIndex];
      if (
        call?.type !== "tool-call" ||
        !isOutsideItsStep(parts, call, callIndex, parts.indexOf(result))
      ) {
        continue;
      }
      const reordered = parts.filter((part) => part !== result);
      reordered.splice(
        answerIndexInStep(reordered, call, reordered.indexOf(call), progress),
        0,
        result,
      );
      parts = reordered;
    }
    if (parts === before) {
      break;
    }
  }
  return parts;
};

/**
 * Each call answered once, in its own step, including results reconstructed
 * by a snapshot and answers synthesized by the SDK (a denial, most often). A
 * result can be stored after later steps, or behind a later part of its own
 * step, where the SDK no longer reads it as the call's answer. Only the
 * provider request reads this: the stored message keeps its parts.
 * Returns the input when nothing moves. Idempotent for finished results; while
 * one still streams behind text, a second pass can add its call's answer.
 */
export const answerCallsInTheirStep = (
  inputParts: readonly ChatPart[],
  progress: MessageProgress = "ended",
): readonly ChatPart[] => {
  const parts = withResultsInTheirStep(
    withOneResultPerCall(inputParts),
    progress,
  );
  const answeredIds = new Set(
    parts.flatMap((part) =>
      part.type === "tool-result" && part.state !== "streaming"
        ? [part.toolCallId]
        : [],
    ),
  );
  // Each answer with the index of the part it goes before, in call order.
  const answers: { answer: ToolResultPart; at: number }[] = [];
  for (const [index, part] of parts.entries()) {
    if (part.type !== "tool-call" || answeredIds.has(part.id)) {
      continue;
    }
    const answer = trailingAnswerOf(part);
    const at = answerIndexInStep(parts, part, index, progress);
    // A step that ends the message already has the SDK's answers after it.
    if (answer !== undefined && at < parts.length) {
      answers.push({ answer, at });
    }
  }
  return answers.length === 0
    ? parts
    : withResultsInTheirStep(
        parts.flatMap((part, index) => [
          ...answers.flatMap(({ answer, at }) =>
            at === index ? [answer] : [],
          ),
          part,
        ]),
        progress,
      );
};

/** `messages` with every assistant message's calls answered in their own
 *  step (`answerCallsInTheirStep`), for a provider request. An assistant
 *  message that ends the history is the one the run continues. */
export const answerHistoryCallsInTheirStep = (
  messages: readonly ChatMessage[],
): ChatMessage[] =>
  messages.map((message, index) => {
    if (message.role !== "assistant") {
      return message;
    }
    const parts = answerCallsInTheirStep(
      message.parts,
      index === messages.length - 1 ? "continued" : "ended",
    );
    return parts === message.parts
      ? message
      : { ...message, parts: [...parts] };
  });
