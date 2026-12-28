import { toolCallStepOf } from "./chat-tool-call-step";

// What stays of an assistant message when a question it asked is answered
// again. The page and the server both cut the message with this one rule, so
// the page shows what the server stores.

type MessagePart = { type: string };

const isToolCall = (part: MessagePart | undefined): boolean =>
  part?.type === "tool-call";

const callIdOf = (part: MessagePart): unknown =>
  "id" in part ? part.id : undefined;

const stepOf = (part: MessagePart): string | undefined =>
  toolCallStepOf("metadata" in part ? part.metadata : undefined);

/**
 * The last call of the step that made the call at `callIndex`. Calls that
 * name their step are matched by name, wherever they stand. Calls stored
 * before steps were recorded name none: those in a row read as one step.
 */
const lastCallIndexOfStep = (
  parts: readonly MessagePart[],
  call: MessagePart,
  callIndex: number,
): number => {
  const step = stepOf(call);
  if (step !== undefined) {
    return parts.findLastIndex(
      (part) => isToolCall(part) && stepOf(part) === step,
    );
  }
  let last = callIndex;
  for (const part of parts.slice(callIndex + 1)) {
    if (!isToolCall(part) || stepOf(part) !== undefined) {
      break;
    }
    last += 1;
  }
  return last;
};

/**
 * The parts of a message up to and including the step that made the call
 * `toolCallId`, without that call's result: the message as it stood when the
 * question was still open, except that the call keeps the answer it holds.
 * A part stored after the step stays only when it belongs to a call that
 * stays (`toolCallId`), since a result can be stored after later steps. Null
 * when the message itself did not make the call; one a sub-agent made is
 * held inside its `subagent` part.
 */
export const partsUntilAnswered = <TPart extends MessagePart>(
  parts: readonly TPart[],
  toolCallId: string,
): TPart[] | null => {
  const callIndex = parts.findIndex(
    (part) => isToolCall(part) && callIdOf(part) === toolCallId,
  );
  const call = parts[callIndex];
  if (call === undefined) {
    return null;
  }
  const last = lastCallIndexOfStep(parts, call, callIndex);
  const keptCallIds = new Set(
    parts
      .slice(0, last + 1)
      .filter(isToolCall)
      .map(callIdOf),
  );
  return parts.filter((part, index) => {
    const ownerId = "toolCallId" in part ? part.toolCallId : undefined;
    if (part.type === "tool-result" && ownerId === toolCallId) {
      return false;
    }
    return index <= last || (ownerId !== undefined && keptCallIds.has(ownerId));
  });
};
