import { panic } from "better-result";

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
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "@stll/api-contract/desktop-runner";

import type { OpenSendWait } from "@/components/chat/chat-ui-tools";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import {
  askUserCardDrafts,
  localRunCardDrafts,
} from "@/features/chat/chat-question-drafts";
import {
  CHAT_STEER_REFUSAL_MESSAGES,
  type ChatSteerRefusal,
} from "@/features/chat/chat-queue.logic";
import type { ChatRuntime } from "@/features/chat/chat-runtime";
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
};

/**
 * Where a message goes, read once, when the member sends it: the page may
 * still wait on other work before the message is ready, and a question that
 * opens in that time is not what it was written for.
 */
export type ChatSendDestination = {
  readonly action: ChatMemberSendAction;
  /** The question the message answers; `null` when it answers none. */
  readonly asked: AskedQuestion | null;
};

/** For a message the member did not write to this thread's composer: it was
 *  never meant for a question open there. */
export const THREAD_MESSAGE = {
  action: CHAT_MEMBER_SEND_ACTION.send,
  asked: null,
} as const satisfies ChatSendDestination;

/** A destination, with what the message does there as the member could see. */
type ReadSendDestination = ChatSendDestination & {
  readonly intent: ChatSendIntent;
};

const answersQuestion = (intent: ChatSendIntent): boolean =>
  intent === CHAT_SEND_INTENT.answerQuestion ||
  intent === CHAT_SEND_INTENT.answerThenSteer;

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

export const chatSendDestination = (
  { state, waiting }: ChatThreadSendRead,
  action: ChatMemberSendAction,
): ReadSendDestination => {
  const intent = chatSendIntent(state, action);
  return {
    action,
    intent,
    asked: answersQuestion(intent) ? askedQuestionOf(waiting) : null,
  };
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
> => {
  const intent = chatSendIntent(state, action);
  return intent === CHAT_SEND_INTENT.answerQuestion ||
    intent === CHAT_SEND_INTENT.answerThenSteer
    ? CHAT_SEND_INTENT.queue
    : intent;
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
  /** Another question opened, which the words were not written for. */
  | "question_changed"
  /** The answer's request got no answer: the words may have arrived. */
  | "answer_unconfirmed"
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

/**
 * What an answer's delivery makes of the words it held. Only words known not
 * to have arrived go anywhere else.
 */
const replyOutcomeOf = (
  delivery: ChatAnswerDelivery,
  isStillAsked: boolean,
): QuestionReplyOutcome => {
  switch (delivery) {
    case "sent":
      return { type: "sent" };
    case "unknown":
      return kept("answer_unconfirmed");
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

/** Why a set's options did not go, which keeps the words after them too. */
const SET_NOT_TAKEN = {
  not_sent: "not_sent",
  partial_not_taken: "partial_not_taken",
  closed: "question_closed",
  unknown: "answer_unconfirmed",
} as const satisfies Record<
  Exclude<ChatAnswerDelivery, "sent">,
  QuestionReplyRefusal
>;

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
  runtime,
  words,
}: ReplyToQuestionOptions): Promise<QuestionReplyOutcome> => {
  const isStillAsked = () => {
    const waiting = openWait();
    return (
      (waiting?.wait === CHAT_SEND_WAIT.question ||
        waiting?.wait === CHAT_SEND_WAIT.questionSet) &&
      questionIdOf(waiting) === questionIdOf(asked)
    );
  };
  if (asked.wait === CHAT_SEND_WAIT.questionSet) {
    // What follows the options is held to what a turn takes mid-turn, before
    // any of it goes.
    if (html.length > DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH) {
      return kept("too_long");
    }
    const { interruptId, questions } = asked.pause;
    // The words follow only an answer the run took, so it never reads them
    // before what was picked.
    const delivery = await runtime.answerLocalRunQuestion(
      interruptId,
      localRunPickedAnswers(questions, localRunCardDrafts.read(interruptId)),
    );
    if (delivery !== "sent") {
      return kept(SET_NOT_TAKEN[delivery]);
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
  const { question } = asked;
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
 * thread. Its words go on into the thread only once they are known not to
 * have reached the question, and never to a question that opened since.
 */
export const routeMessage = async ({
  destination: { action, asked },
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
  const intoThread = (): MessageRoute => {
    const { state } = readThread();
    return {
      type: "thread",
      state,
      intent: threadMessageIntent(state, action),
    };
  };
  if (asked === null || message === null) {
    return intoThread();
  }
  const outcome = await replyToQuestion({
    asked,
    ...message,
    openWait: () => readThread().waiting,
    runtime,
  });
  switch (outcome.type) {
    case "sent":
    case "kept":
      return outcome;
    case "own_message":
      return {
        type: "thread",
        state: readThread().state,
        intent: CHAT_SEND_INTENT.queue,
      };
    case "rerouted":
      // Another question opened meanwhile, which the words do not answer.
      return chatSendDestination(readThread(), action).asked === null
        ? intoThread()
        : { type: "kept", reason: "question_changed" };
    default:
      outcome satisfies never;
      return panic("Unhandled question reply outcome");
  }
};
