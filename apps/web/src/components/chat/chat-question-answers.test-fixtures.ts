import {
  type ChatQuestionAnswers,
  createQuestionAnswers,
  NO_QUESTION_ANSWERS,
} from "@/features/chat/chat-question-answers";

/** The page's answers, which outlive every card a test shows and closes. */
export const createShownQuestionAnswers = () => {
  let shown: ChatQuestionAnswers = NO_QUESTION_ANSWERS;
  const listeners = new Set<() => void>();
  const { hold, send } = createQuestionAnswers({
    isAsked: () => true,
    show: (next) => {
      shown = next;
      for (const listener of listeners) {
        listener();
      }
    },
  });
  return {
    hold,
    send,
    read: () => shown,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
