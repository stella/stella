import { panic } from "better-result";

import type { AskUserOutput } from "@stll/api-contract/chat-ask-user";

/**
 * What became of an answer to a card. Only `sent` took the words: the server
 * has a request that carries them.
 * - `not_sent`: the server does not have it; the card is open for another try.
 * - `partial_not_taken`: it leaves questions open, and the computer's stella
 *   desktop takes only a whole set, so nothing was sent.
 * - `closed`: it came after another answer or the question's end.
 * - `unknown`: its request got no answer, so the server may have it. Nothing
 *   sends its words again but the member.
 */
export type ChatAnswerDelivery =
  "sent" | "not_sent" | "partial_not_taken" | "closed" | "unknown";

/** Any other end than the server taking the answer. */
export type UntakenAnswerDelivery = Exclude<ChatAnswerDelivery, "sent">;

/**
 * What an answer says, as its card shows it, whether the card or a message
 * gave it:
 * - `answers`: a local run's, by question id. A secret is held only as
 *   answered, never its value (`shownLocalRunAnswers`).
 * - `output`: the tool output of an ask-user card.
 * - `approval`: a decision on a step, which its own card shows.
 */
export type ChatGivenAnswer =
  | { readonly type: "approval" }
  | { readonly type: "dismissal" }
  | {
      readonly type: "answers";
      readonly answers: Readonly<Record<string, readonly string[]>>;
    }
  | { readonly type: "output"; readonly output: AskUserOutput };

/**
 * Where the answer to a question is. A question without one is open.
 * - `sending`: a request takes it to the server.
 * - `held`: it waits for the turn's other cards; they go out together.
 * - `sent`: the server has it.
 * - `closed`: the question ended without it.
 */
export type ChatQuestionAnswer = {
  readonly status: "sending" | "held" | "sent" | "closed";
  readonly given: ChatGivenAnswer;
};

/**
 * The answers of a thread's questions, by the id of the wait each answers: a
 * question's call, or the approval a step waits for.
 */
export type ChatQuestionAnswers = ReadonlyMap<string, ChatQuestionAnswer>;

export const NO_QUESTION_ANSWERS: ReadonlyMap<string, ChatQuestionAnswer> =
  new Map();

/**
 * Whether an answer is a question's `first`, or is given `again` to one whose
 * stored answer stands until another is sent.
 */
type ChatAnswerAttempt = "first" | "again";

/** Where a question is once an attempt to answer it ended so: `null`, as the
 *  thread shows it, open or with its stored answer. */
const statusAfter = (
  delivery: ChatAnswerDelivery,
  attempt: ChatAnswerAttempt,
): "sent" | "closed" | null => {
  switch (delivery) {
    case "sent":
      return "sent";
    case "closed":
      return attempt === "first" ? "closed" : null;
    case "not_sent":
    case "partial_not_taken":
    case "unknown":
      return null;
    default:
      delivery satisfies never;
      return panic("Unhandled answer delivery");
  }
};

/** Whether the server may still come to have an answer it does not yet. */
export const isAnswerOnItsWay = (
  answer: ChatQuestionAnswer | undefined,
): boolean => answer?.status === "sending" || answer?.status === "held";

type SendQuestionAnswerOptions = {
  questionId: string;
  attempt: ChatAnswerAttempt;
  given: ChatGivenAnswer;
  /** What the answer says, to tell it from another to the same question. */
  content: string;
  /** Takes it to the server; `progress` hears whether it waits meanwhile. */
  deliver: (
    progress: (status: "sending" | "held") => void,
  ) => Promise<ChatAnswerDelivery>;
};

/**
 * The one owner of where each answer of a thread is. It lives as long as the
 * page holds the thread, so a card that closes and opens again reads what
 * became of an answer it, or another card, sent.
 */
export const createQuestionAnswers = ({
  isAsked,
  show,
}: {
  /** Whether the thread still shows the question, open or answered. */
  isAsked: (questionId: string) => boolean;
  show: (answers: ChatQuestionAnswers) => void;
}) => {
  let answers = NO_QUESTION_ANSWERS;
  const onTheirWay = new Map<
    string,
    { content: string; delivery: Promise<ChatAnswerDelivery> }
  >();
  /** The questions an answer may have reached without the page hearing so. */
  const unconfirmed = new Set<string>();
  const put = (
    questionId: string,
    { given, status }: ChatQuestionAnswer,
  ): void => {
    answers = new Map(answers).set(questionId, { given, status });
    show(answers);
  };
  const reopen = (questionId: string): void => {
    const rest = new Map(answers);
    rest.delete(questionId);
    answers = rest;
    show(answers);
  };

  /**
   * What an answer that did not go is told. One the page never heard about
   * may be why this one was not taken, so its words cannot be told unsent.
   */
  const untaken = (
    questionId: string,
    delivery: UntakenAnswerDelivery,
  ): ChatAnswerDelivery => (unconfirmed.has(questionId) ? "unknown" : delivery);

  return {
    /** Forgets the settled answers of questions the thread shows no more. */
    dropGone: () => {
      const kept = [...answers].filter(
        ([questionId]) => onTheirWay.has(questionId) || isAsked(questionId),
      );
      if (kept.length < answers.size) {
        answers = new Map(kept);
        show(answers);
      }
    },
    untaken,
    /**
     * Holds the question while `work` its answer rests on runs, such as
     * storing a grant: its card takes no other answer meanwhile. An answer
     * still has to be sent after.
     */
    hold: async (
      questionId: string,
      work: () => Promise<void>,
    ): Promise<void> => {
      if (onTheirWay.has(questionId)) {
        await work();
        return;
      }
      put(questionId, { given: { type: "approval" }, status: "sending" });
      try {
        await work();
      } finally {
        if (!onTheirWay.has(questionId)) {
          reopen(questionId);
        }
      }
    },
    /** Whether an attempt for the question has not settled yet. */
    isOnItsWay: (questionId: string) => onTheirWay.has(questionId),
    /**
     * Sends an answer. While one to the same question is on its way, another
     * joins it and hears what became of it; words the first did not carry
     * are not told that they were sent.
     */
    send: async ({
      attempt,
      content,
      deliver,
      given,
      questionId,
    }: SendQuestionAnswerOptions): Promise<ChatAnswerDelivery> => {
      const first = onTheirWay.get(questionId);
      if (first !== undefined) {
        const delivery = await first.delivery;
        return delivery === "sent" && first.content !== content
          ? "closed"
          : delivery;
      }
      put(questionId, { given, status: "sending" });
      const deliverAndSettle = async (): Promise<ChatAnswerDelivery> => {
        let delivery: ChatAnswerDelivery = "not_sent";
        try {
          const outcome = await deliver((status) =>
            put(questionId, { given, status }),
          );
          delivery =
            outcome === "sent" ? outcome : untaken(questionId, outcome);
        } finally {
          onTheirWay.delete(questionId);
          if (delivery === "unknown") {
            unconfirmed.add(questionId);
          } else if (delivery === "sent") {
            unconfirmed.delete(questionId);
          }
          const status = statusAfter(delivery, attempt);
          if (status === null || !isAsked(questionId)) {
            reopen(questionId);
          } else {
            put(questionId, { given, status });
          }
        }
        return delivery;
      };
      const delivery = deliverAndSettle();
      onTheirWay.set(questionId, { content, delivery });
      return await delivery;
    },
  };
};
