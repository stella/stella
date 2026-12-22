import { panic, Result } from "better-result";

import { askUserOutputOfReply } from "@stll/api-contract/chat-ask-user-draft";
import {
  localRunAnswersOfReply,
  localRunPickedAnswers,
} from "@stll/api-contract/chat-local-run-question";
import { CHAT_LOCAL_RUN_STEER_SOURCE } from "@stll/api-contract/chat-run-target";
import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
  CHAT_SEND_WAIT,
  type ChatMemberSendAction,
  type ChatSendIntent,
  chatSendIntent,
  type ChatThreadSendState,
} from "@stll/api-contract/chat-send-intent";

import type { OpenSendWait } from "@/components/chat/chat-ui-tools";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import {
  askUserCardDrafts,
  localRunCardPicks,
} from "@/features/chat/chat-question-drafts";
import {
  CHAT_STEER_REFUSAL_MESSAGES,
  type ChatSteerRefusal,
} from "@/features/chat/chat-queue.logic";
import type { ChatRun, ChatRuntime } from "@/features/chat/chat-runtime";
import type { TranslationKey } from "@/i18n/types";
import { createUuid } from "@/lib/uuid";

/** An open question a message answers. */
export type AskedQuestion = Extract<
  OpenSendWait,
  {
    wait: typeof CHAT_SEND_WAIT.question | typeof CHAT_SEND_WAIT.questionSet;
  }
>;

/** What the thread does now, and what it waits on the member for. */
export type ChatThreadSendRead = {
  readonly state: ChatThreadSendState;
  readonly waiting: OpenSendWait | null;
  /** The run the page reads now (`ChatRuntime.currentRun`). */
  readonly run: ChatRun;
};

/**
 * Where a message goes, read once, when the member sends it: the page may
 * still wait on other work before the message is ready, and a question that
 * opens in that time is not what it was written for.
 */
export type ChatSendDestination = {
  readonly action: ChatMemberSendAction;
  readonly to:
    | { readonly type: "thread" }
    | {
        /** The question the message answers, in the run that asks it. */
        readonly type: "question";
        readonly asked: AskedQuestion;
        readonly run: ChatRun;
      }
    /** A card asks for a secret, which the words may be: nothing is sent. */
    | { readonly type: "secret_card" };
};

/** For a message the member did not write to this thread's composer: it was
 *  never meant for a question open there. */
export const THREAD_MESSAGE = {
  action: CHAT_MEMBER_SEND_ACTION.send,
  to: { type: "thread" },
} as const satisfies ChatSendDestination;

/** A destination, with what the message does there as the member could see. */
type ReadSendDestination = ChatSendDestination & {
  readonly intent: ChatSendIntent;
};

const askedQuestionOf = (waiting: OpenSendWait | null): AskedQuestion => {
  switch (waiting?.wait) {
    case CHAT_SEND_WAIT.question:
    case CHAT_SEND_WAIT.questionSet:
      return waiting;
    case CHAT_SEND_WAIT.optionsOnly:
    case CHAT_SEND_WAIT.secretQuestion:
    case CHAT_SEND_WAIT.approval:
    case CHAT_SEND_WAIT.other:
    case undefined:
      return panic("A message answers a question the thread does not ask");
    default:
      waiting satisfies never;
      return panic("Unhandled chat wait");
  }
};

const sendTargetOf = (
  intent: ChatSendIntent,
  { run, waiting }: ChatThreadSendRead,
): ChatSendDestination["to"] => {
  switch (intent) {
    case CHAT_SEND_INTENT.answerQuestion:
    case CHAT_SEND_INTENT.answerThenSteer:
      return { type: "question", asked: askedQuestionOf(waiting), run };
    case CHAT_SEND_INTENT.enterInCard:
      return { type: "secret_card" };
    case CHAT_SEND_INTENT.queue:
    case CHAT_SEND_INTENT.start:
    case CHAT_SEND_INTENT.steer:
      return { type: "thread" };
    default:
      intent satisfies never;
      return panic("Unhandled send intent");
  }
};

export const chatSendDestination = (
  read: ChatThreadSendRead,
  action: ChatMemberSendAction,
): ReadSendDestination => {
  const intent = chatSendIntent(read.state, action);
  return { action, intent, to: sendTargetOf(intent, read) };
};

/**
 * What a message that answers no question does in the thread as it is now. A
 * question open by then came after the message, which waits behind it.
 */
export const threadMessageIntent = (
  state: ChatThreadSendState,
  action: ChatMemberSendAction,
): Exclude<
  ChatSendIntent,
  | typeof CHAT_SEND_INTENT.answerQuestion
  | typeof CHAT_SEND_INTENT.answerThenSteer
  | typeof CHAT_SEND_INTENT.enterInCard
> => {
  const intent = chatSendIntent(state, action);
  switch (intent) {
    case CHAT_SEND_INTENT.answerQuestion:
    case CHAT_SEND_INTENT.answerThenSteer:
    case CHAT_SEND_INTENT.enterInCard:
      return CHAT_SEND_INTENT.queue;
    case CHAT_SEND_INTENT.queue:
    case CHAT_SEND_INTENT.start:
    case CHAT_SEND_INTENT.steer:
      return intent;
    default:
      intent satisfies never;
      return panic("Unhandled send intent");
  }
};

/** Why the words of a message that answers a question went nowhere. */
export type QuestionReplyRefusal =
  /** More than one answer holds. */
  | "too_long"
  /** The computer's stella desktop takes only a whole set of answers. */
  | "partial_not_taken"
  | "not_sent"
  /** The questions were answered elsewhere, or the turn went on. */
  | "question_closed"
  /** The words may be the secret a card asks for, which goes only there. */
  | "secret_in_card"
  /** The answer's request got no answer: the words may have arrived. */
  | "answer_unconfirmed"
  /** The turn ended before it said whether it took the words. */
  | "message_unconfirmed"
  /** The options picked went; the words after them did not. */
  | { readonly messageRefused: ChatSteerRefusal };

/**
 * What became of a message sent to a question. Words the question did not
 * take stay with the member: they were written for it, never as a message.
 */
export type QuestionReplyOutcome =
  | { readonly type: "sent" }
  | { readonly type: "kept"; readonly reason: QuestionReplyRefusal };

const QUESTION_REPLY_NOTICE_KEYS = {
  too_long: "chat.replyKept.tooLong",
  partial_not_taken: "chat.replyKept.partialNotTaken",
  not_sent: "chat.replyKept.notSent",
  question_closed: "chat.replyKept.questionClosed",
  secret_in_card: "chat.replyKept.secretInCard",
  answer_unconfirmed: "chat.replyKept.answerUnconfirmed",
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

/** Why an answer that did not go left its words where they were. */
const untakenReasonOf = (
  delivery: Exclude<ChatAnswerDelivery, "sent">,
  isStillAsked: boolean,
): QuestionReplyRefusal => {
  switch (delivery) {
    case "unknown":
      return "answer_unconfirmed";
    case "partial_not_taken":
      return "partial_not_taken";
    case "not_sent":
      // A question that is gone cannot be answered on another try.
      return isStillAsked ? "not_sent" : "question_closed";
    case "closed":
      return "question_closed";
    default:
      delivery satisfies never;
      return panic("Unhandled answer delivery");
  }
};

/** What tells one open question from another. */
const questionIdOf = (waiting: AskedQuestion): string => {
  if (waiting.wait === CHAT_SEND_WAIT.questionSet) {
    return waiting.pause.interruptId;
  }
  return waiting.question.type === "ask-user"
    ? waiting.question.toolCallId
    : waiting.question.pause.interruptId;
};

type ReplyToQuestionOptions = {
  /** The question open when the member sent the message. */
  asked: AskedQuestion;
  /** The message as the composer wrote it, which a run is steered with. */
  html: string;
  /** What the thread waits on now, read once the answer was tried. */
  openWait: () => OpenSendWait | null;
  /** The run that asked it when the member sent the message. */
  run: ChatRun;
  runtime: Pick<
    ChatRuntime,
    "answerAskUser" | "answerLocalRunQuestion" | "steerLocalTurn"
  >;
  /** The message as plain text, which an answer holds. */
  words: string;
};

/**
 * Answers the question a message was sent to with its words and the options
 * picked on the question's card, as the card's own answer. Several questions of
 * a local run take the options picked as their answer and the words as a
 * message to the run right after.
 */
export const replyToQuestion = async ({
  asked,
  html,
  openWait,
  run,
  runtime,
  words,
}: ReplyToQuestionOptions): Promise<QuestionReplyOutcome> => {
  const outcomeOf = (delivery: ChatAnswerDelivery): QuestionReplyOutcome =>
    delivery === "sent"
      ? { type: "sent" }
      : kept(untakenReasonOf(delivery, isStillAsked()));
  const isStillAsked = () => {
    const waiting = openWait();
    return (
      (waiting?.wait === CHAT_SEND_WAIT.question ||
        waiting?.wait === CHAT_SEND_WAIT.questionSet) &&
      questionIdOf(waiting) === questionIdOf(asked)
    );
  };
  if (asked.wait === CHAT_SEND_WAIT.questionSet) {
    const { interruptId, questions } = asked.pause;
    const picks = localRunCardPicks.read(interruptId);
    // The reader brings an HTML parser, which only this message needs.
    const reader = await Result.tryPromise(
      async () => await import("@stll/chat/html-to-markdown"),
    );
    if (Result.isError(reader)) {
      return kept("not_sent");
    }
    const picked = localRunPickedAnswers(questions, picks, {
      sent: html,
      read: reader.value.readMessageHtml(html),
    });
    if (picked === null) {
      return kept("too_long");
    }
    // The words follow only an answer the run took, so it never reads them
    // before what was picked.
    const outcome = outcomeOf(
      await runtime.answerLocalRunQuestion(interruptId, picked),
    );
    if (outcome.type !== "sent") {
      return outcome;
    }
    const steered = await runtime.steerLocalTurn({
      inputId: createUuid(),
      run,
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
  const { question } = asked;
  switch (question.type) {
    case "ask-user":
      return outcomeOf(
        await runtime.answerAskUser({
          toolCallId: question.toolCallId,
          output: askUserOutputOfReply(
            question.questions,
            askUserCardDrafts.read(question.toolCallId),
            words,
          ),
        }),
      );
    case "local-run": {
      const { interruptId, questions } = question.pause;
      const answers = localRunAnswersOfReply(
        questions,
        localRunCardPicks.read(interruptId),
        words,
      );
      return answers === null
        ? kept("too_long")
        : outcomeOf(await runtime.answerLocalRunQuestion(interruptId, answers));
    }
    default:
      question satisfies never;
      return panic("Unhandled chat question");
  }
};

/** What a message leaves the thread to do, once any question it answers is
 *  settled. */
export type MessageRoute =
  | { readonly type: "sent" }
  | { readonly type: "kept"; readonly reason: QuestionReplyRefusal }
  | {
      /** The message goes into the thread, as it is now. */
      readonly type: "thread";
      readonly state: ChatThreadSendState;
      readonly intent: ReturnType<typeof threadMessageIntent>;
    };

/**
 * Takes a message to the question it was sent to, or says what it does in the
 * thread. A message sent to a question never goes anywhere else.
 */
export const routeMessage = async ({
  destination: { action, to },
  message,
  readThread,
  runtime,
}: {
  destination: ChatSendDestination;
  /** `null` for files, mentions or an anonymized message: an answer holds
   *  words. */
  message: { readonly html: string; readonly words: string } | null;
  readThread: () => ChatThreadSendRead;
  runtime: ReplyToQuestionOptions["runtime"];
}): Promise<MessageRoute> => {
  if (to.type === "secret_card") {
    return { type: "kept", reason: "secret_in_card" };
  }
  if (to.type === "question" && message !== null) {
    return await replyToQuestion({
      asked: to.asked,
      ...message,
      openWait: () => readThread().waiting,
      run: to.run,
      runtime,
    });
  }
  const { state } = readThread();
  return {
    type: "thread",
    state,
    intent: threadMessageIntent(state, action),
  };
};
