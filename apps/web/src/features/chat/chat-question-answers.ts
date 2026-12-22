/**
 * What became of an answer to a card. Only `sent` took the words: the server
 * has a request that carries them. Those of any other are still the member's
 * to send: `not_sent` leaves the card open for another try, `closed` came
 * after another answer or the question's end.
 */
export type ChatAnswerDelivery = "sent" | "not_sent" | "closed";

/**
 * Where the answer to a question is. A question without one is open.
 * - `sending`: a request takes it to the server.
 * - `held`: it waits for the turn's other cards; they go out together.
 * - `sent`: the server has it.
 * - `closed`: the question ended without it.
 */
export type ChatQuestionAnswer = {
  readonly status: "sending" | "held" | "sent" | "closed";
  readonly reply: "answers" | "dismissal";
};

/**
 * The answers of a thread's questions, by the id of the wait each answers: a
 * question's call, or the approval a step waits for.
 */
export type ChatQuestionAnswers = ReadonlyMap<string, ChatQuestionAnswer>;

export const NO_QUESTION_ANSWERS: ReadonlyMap<string, ChatQuestionAnswer> =
  new Map();

/** Whether the server may still come to have an answer it does not yet. */
export const isAnswerOnItsWay = (
  answer: ChatQuestionAnswer | undefined,
): boolean => answer?.status === "sending" || answer?.status === "held";

type SendQuestionAnswerOptions = {
  questionId: string;
  reply: ChatQuestionAnswer["reply"];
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
  const put = (
    questionId: string,
    { reply, status }: ChatQuestionAnswer,
  ): void => {
    answers = new Map(answers).set(questionId, { reply, status });
    show(answers);
  };
  const reopen = (questionId: string): void => {
    const rest = new Map(answers);
    rest.delete(questionId);
    answers = rest;
    show(answers);
  };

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
      put(questionId, { reply: "answers", status: "sending" });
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
      content,
      deliver,
      questionId,
      reply,
    }: SendQuestionAnswerOptions): Promise<ChatAnswerDelivery> => {
      const first = onTheirWay.get(questionId);
      if (first !== undefined) {
        const delivery = await first.delivery;
        return delivery === "sent" && first.content !== content
          ? "closed"
          : delivery;
      }
      put(questionId, { reply, status: "sending" });
      const attempt = async (): Promise<ChatAnswerDelivery> => {
        let delivery: ChatAnswerDelivery = "not_sent";
        try {
          delivery = await deliver((status) =>
            put(questionId, { reply, status }),
          );
        } finally {
          onTheirWay.delete(questionId);
          if (delivery === "not_sent" || !isAsked(questionId)) {
            reopen(questionId);
          } else {
            put(questionId, { reply, status: delivery });
          }
        }
        return delivery;
      };
      const delivery = attempt();
      onTheirWay.set(questionId, { content, delivery });
      return await delivery;
    },
  };
};
