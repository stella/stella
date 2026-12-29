import { EventSchema } from "@ag-ui/core/schemas";
import { EventType } from "@tanstack/ai";
import * as v from "valibot";

import {
  AGENT_HARNESSES,
  type AgentHarness,
  harnessSessionIdEvent,
} from "@stll/api-contract/agent-harness";
import {
  chatLocalRunAnswersRefusal,
  type ChatLocalRunQuestionReply,
  chatLocalRunQuestionReplySchema,
  chatLocalRunQuestionsSchema as questionsSchema,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_DESKTOP_MESSAGE,
  type DesktopRunnerChunk,
  type DesktopRunnerDesktopMessage,
} from "@stll/api-contract/desktop-runner";

import { isRecord } from "@/api/lib/type-guards";

const requestIdSchema = v.pipe(v.string(), v.uuid());
const sessionIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(256));

/**
 * The ids of the requests a run message asks, as the desktop sent them. A
 * request's close is none: it may name the harness's own id, of any spelling.
 */
const namedRequestIds = (message: DesktopRunnerDesktopMessage): unknown[] => {
  if (message.type === DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest) {
    return [message.requestId];
  }
  if (
    message.type !== DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent ||
    message.chunk.type !== EventType.RUN_FINISHED ||
    !isRecord(message.chunk["outcome"]) ||
    !Array.isArray(message.chunk["outcome"]["interrupts"])
  ) {
    return [];
  }
  const interrupts: unknown[] = message.chunk["outcome"]["interrupts"];
  return interrupts.map((interrupt) =>
    isRecord(interrupt) ? interrupt["id"] : undefined,
  );
};

/**
 * Whether every request a run message asks is in the one spelling of a UUID,
 * lower case, as a desktop mints it and an answer names it.
 */
export const spellsRequestsPlainly = (
  message: DesktopRunnerDesktopMessage,
): boolean =>
  namedRequestIds(message).every(
    (id) => !v.is(requestIdSchema, id) || id === id.toLowerCase(),
  );

/**
 * The harness session a chunk reports its run opened: the
 * `<harness>.session-id` CUSTOM event a harness sends once the session it
 * started or resumed took the turn, before any of the turn's output. Any
 * other chunk reports none.
 */
export const openedSessionOf = (
  chunk: unknown,
): { harness: AgentHarness; sessionId: string } | null => {
  if (!isRecord(chunk) || chunk["type"] !== EventType.CUSTOM) {
    return null;
  }
  const harness = AGENT_HARNESSES.find(
    (candidate) => harnessSessionIdEvent(candidate) === chunk["name"],
  );
  const value = chunk["value"];
  const sessionId = isRecord(value) ? value["sessionId"] : undefined;
  return harness !== undefined && v.is(sessionIdSchema, sessionId)
    ? { harness, sessionId }
    : null;
};

type HarnessQuestions = v.InferOutput<typeof questionsSchema>;

/** The blocking question a run paused on, as its interrupt names it. */
export type QuestionPause = {
  type: "question";
  /** The request id an answer names; the interrupt's id. */
  requestId: string;
  /** The tool call the question is persisted as; the answer continues it. */
  toolCallId: string;
  questions: HarnessQuestions;
};

/**
 * The blocking question among a pause's interrupts: the one whose
 * `metadata.kind` is `"question"`. Its id is the request id an answer names;
 * the desktop mints it as a UUID, so a question without one cannot be
 * answered and is malformed. So is one without the `toolCallId` its tool call
 * is persisted as, since the chat continuation answers that call, and one
 * whose `metadata.questions` an answer cannot be checked against. The harness
 * asks one question request at a time, so two are malformed too. The live
 * chunk and a stored turn's resume snapshot carry the same interrupts, so
 * both read alike.
 */
export const questionInterruptOf = (
  interrupts: readonly unknown[],
): { type: "none" } | QuestionPause | { type: "malformed" } => {
  const pauses = interrupts.filter(
    (interrupt): interrupt is Record<string, unknown> =>
      isRecord(interrupt) &&
      isRecord(interrupt["metadata"]) &&
      interrupt["metadata"]["kind"] === "question",
  );
  const [interrupt, ...rest] = pauses;
  if (interrupt === undefined) {
    return { type: "none" };
  }
  const requestId = interrupt["id"];
  const toolCallId = interrupt["toolCallId"];
  const metadata = interrupt["metadata"];
  const questions = v.safeParse(
    questionsSchema,
    isRecord(metadata) ? metadata["questions"] : undefined,
  );
  return rest.length === 0 &&
    v.is(requestIdSchema, requestId) &&
    typeof toolCallId === "string" &&
    questions.success
    ? {
        type: "question",
        requestId,
        toolCallId,
        questions: questions.output,
      }
    : { type: "malformed" };
};

/**
 * Whether a chunk pauses its run for a blocking question: a `RUN_FINISHED`
 * whose interrupt has `metadata.kind: "question"` (`questionInterruptOf`).
 */
export const questionPauseOf = (
  chunk: unknown,
): { type: "none" } | QuestionPause | { type: "malformed" } => {
  if (
    !isRecord(chunk) ||
    chunk["type"] !== EventType.RUN_FINISHED ||
    !isRecord(chunk["outcome"]) ||
    chunk["outcome"]["type"] !== "interrupt" ||
    !Array.isArray(chunk["outcome"]["interrupts"])
  ) {
    return { type: "none" };
  }
  const interrupts: unknown[] = chunk["outcome"]["interrupts"];
  return questionInterruptOf(interrupts);
};

/**
 * The answers a resume payload gives a paused question, or why they are
 * refused: a payload that is not `chatLocalRunQuestionReplySchema`, or
 * answers the harness would refuse (`chatLocalRunAnswersRefusal`). The chat
 * continuation check and the run's answer delivery both read a reply here,
 * so the two can never disagree. The reason names question ids and payload
 * fields only, never what was answered.
 */
export const questionReplyOf = (
  payload: unknown,
  questions: HarnessQuestions,
):
  | { type: "answers"; answers: ChatLocalRunQuestionReply["answers"] }
  | { type: "refused"; reason: string } => {
  const reply = v.safeParse(chatLocalRunQuestionReplySchema, payload);
  if (!reply.success) {
    return {
      type: "refused",
      reason: `The answer is not a question reply: ${reply.issues
        .map((issue) => v.getDotPath(issue) ?? "payload")
        .join(", ")}`,
    };
  }
  const refusal = chatLocalRunAnswersRefusal(questions, reply.output.answers);
  return refusal === null
    ? { type: "answers", answers: reply.output.answers }
    : { type: "refused", reason: refusal };
};

/**
 * Whether a chunk's fields match its AG-UI event, the protocol TanStack's
 * `StreamChunk` is. The wire contract checks only the chunk's type; the event
 * log stores only chunks a reader can fold, so a malformed one is refused
 * before it is acknowledged, while the desktop can still be fixed and resend.
 * Fields TanStack adds beyond AG-UI are kept and left to the folding reader.
 * A question pause must name the one request an answer can match.
 */
export const isFoldableChunk = (chunk: DesktopRunnerChunk): boolean =>
  EventSchema.safeParse(chunk).success &&
  questionPauseOf(chunk).type !== "malformed";
