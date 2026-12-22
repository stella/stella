import { panic } from "better-result";

import { askUserOutputOfReply } from "@stll/api-contract/chat-ask-user-draft";
import {
  localRunAnswersOfReply,
  localRunPickedAnswers,
} from "@stll/api-contract/chat-local-run-question";
import { CHAT_LOCAL_RUN_STEER_SOURCE } from "@stll/api-contract/chat-run-target";
import { CHAT_SEND_WAIT } from "@stll/api-contract/chat-send-intent";

import type { OpenSendWait } from "@/components/chat/chat-ui-tools";
import {
  askUserCardDrafts,
  localRunCardDrafts,
} from "@/features/chat/chat-question-drafts";
import {
  CHAT_STEER_REFUSAL_MESSAGES,
  type ChatSteerRefusal,
} from "@/features/chat/chat-queue.logic";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import type { ChatRuntime } from "@/features/chat/chat-runtime";
import type { TranslationKey } from "@/i18n/types";
import { createUuid } from "@/lib/uuid";

/** Why the words of a message that answers a question went nowhere. */
export type QuestionReplyRefusal =
  /** More than one answer holds. */
  | "too_long"
  /** The computer's stella desktop takes only a whole set of answers. */
  | "partial_not_taken"
  | "not_sent"
  /** The questions were answered elsewhere, or the turn went on. */
  | "question_closed"
  /** Another question opened, which the words were not written for. */
  | "question_changed"
  /** The turn ended before it said whether it took the words. */
  | "message_unconfirmed"
  /** The options picked went; the words after them did not. */
  | { readonly messageRefused: ChatSteerRefusal };

/**
 * What became of a message sent while a question is open. `rerouted`: the
 * question closed first, so the message goes where the thread now takes it.
 * `own_message`: its card still shows though it was answered or is over, so
 * the words wait their turn as a message.
 */
export type QuestionReplyOutcome =
  | { readonly type: "sent" }
  | { readonly type: "rerouted" }
  | { readonly type: "own_message" }
  | { readonly type: "kept"; readonly reason: QuestionReplyRefusal };

const QUESTION_REPLY_NOTICE_KEYS = {
  too_long: "chat.replyKept.tooLong",
  partial_not_taken: "chat.replyKept.partialNotTaken",
  not_sent: "chat.replyKept.notSent",
  question_closed: "chat.replyKept.questionClosed",
  question_changed: "chat.replyKept.questionChanged",
  message_unconfirmed: "chat.replyKept.messageUnconfirmed",
} as const satisfies Record<
  Exclude<QuestionReplyRefusal, object>,
  TranslationKey
>;

type QuestionReplyNotice = {
  readonly title: TranslationKey;
  readonly description?: TranslationKey;
};

/** What the member is told while the composer keeps the words. */
export const questionReplyNotice = (
  reason: QuestionReplyRefusal,
): QuestionReplyNotice =>
  typeof reason === "object"
    ? {
        title: "chat.replyKept.messageRefused",
        description: CHAT_STEER_REFUSAL_MESSAGES[reason.messageRefused],
      }
    : { title: QUESTION_REPLY_NOTICE_KEYS[reason] };

const kept = (reason: QuestionReplyRefusal): QuestionReplyOutcome => ({
  type: "kept",
  reason,
});

/** What an answer's delivery makes of the words it held. */
const replyOutcomeOf = (
  delivery: ChatAnswerDelivery,
  isStillAsked: boolean,
): QuestionReplyOutcome => {
  switch (delivery) {
    case "sent":
      return { type: "sent" };
    case "partial_not_taken":
      return kept("partial_not_taken");
    case "not_sent":
      return isStillAsked ? kept("not_sent") : { type: "rerouted" };
    case "closed":
      return { type: isStillAsked ? "own_message" : "rerouted" };
    default:
      delivery satisfies never;
      return panic("Unhandled answer delivery");
  }
};

type ReplyToOpenQuestionOptions = {
  /** The message as the composer wrote it, which a run is steered with. */
  html: string;
  /** What the thread waits on now, read again once the answer was tried. */
  openWait: () => OpenSendWait | null;
  runtime: Pick<
    ChatRuntime,
    "answerAskUser" | "answerLocalRunQuestion" | "steerLocalTurn"
  >;
  /** The message as plain text, which an answer holds. */
  words: string;
};

/**
 * Answers the question the turn waits on with the words of a message and the
 * options picked on its card, as the card's own answer. Several questions of
 * a local run take the options picked as their answer and the words as a
 * message to the run right after.
 */
export const replyToOpenQuestion = async ({
  html,
  openWait,
  runtime,
  words,
}: ReplyToOpenQuestionOptions): Promise<QuestionReplyOutcome> => {
  const waiting = openWait();
  const isStillAsked = () => openWait()?.wait === waiting?.wait;
  if (waiting?.wait === CHAT_SEND_WAIT.questionSet) {
    const { interruptId, questions } = waiting.pause;
    // The words follow only an answer the run took, so it never reads them
    // before what was picked.
    const delivery = await runtime.answerLocalRunQuestion(
      interruptId,
      localRunPickedAnswers(questions, localRunCardDrafts.read(interruptId)),
    );
    if (delivery !== "sent") {
      return kept(delivery === "closed" ? "question_closed" : delivery);
    }
    const steered = await runtime.steerLocalTurn({
      inputId: createUuid(),
      source: { type: CHAT_LOCAL_RUN_STEER_SOURCE.composer },
      text: html,
    });
    switch (steered.type) {
      case "steered":
        return { type: "sent" };
      case "refused":
        return kept({ messageRefused: steered.reason });
      case "unsettled":
        return kept("message_unconfirmed");
      default:
        steered satisfies never;
        return panic("Unhandled steer outcome");
    }
  }
  if (waiting?.wait !== CHAT_SEND_WAIT.question) {
    return { type: "rerouted" };
  }
  const { question } = waiting;
  switch (question.type) {
    case "ask-user":
      return replyOutcomeOf(
        await runtime.answerAskUser({
          toolCallId: question.toolCallId,
          output: askUserOutputOfReply(
            question.questions,
            askUserCardDrafts.read(question.toolCallId),
            words,
          ),
        }),
        isStillAsked(),
      );
    case "local-run": {
      const { interruptId, questions } = question.pause;
      const answers = localRunAnswersOfReply(
        questions,
        localRunCardDrafts.read(interruptId),
        words,
      );
      return answers === null
        ? kept("too_long")
        : replyOutcomeOf(
            await runtime.answerLocalRunQuestion(interruptId, answers),
            isStillAsked(),
          );
    }
    default:
      question satisfies never;
      return panic("Unhandled chat question");
  }
};
