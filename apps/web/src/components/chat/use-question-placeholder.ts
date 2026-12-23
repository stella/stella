import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { OpenChatQuestion } from "@/components/chat/chat-ui-tools";
import { useChatAnonymized } from "@/lib/chat-anonymized-store";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

const offersOptions = (question: OpenChatQuestion): boolean => {
  switch (question.type) {
    case "ask-user":
      return question.questions.some(
        ({ options }) => options !== undefined && options.length > 0,
      );
    case "local-run":
      return question.pause.questions.some(({ options }) => options.length > 0);
    default:
      question satisfies never;
      return panic("Unhandled chat question");
  }
};

/**
 * What the composer asks for: an answer while a message sent from it answers
 * `question` (`questionPlaceholder`), `usual` otherwise. An anonymized
 * thread's messages wait behind the question, so they answer none.
 */
export const useQuestionPlaceholder = <TUsual extends string | undefined>(
  threadRef: ChatThreadRef,
  question: OpenChatQuestion | null,
  usual: TUsual,
): {
  placeholder: string | TUsual;
  questionPlaceholder: string | undefined;
} => {
  const t = useTranslations();
  const anonymized = useChatAnonymized(threadRef);
  if (question === null || anonymized) {
    return { placeholder: usual, questionPlaceholder: undefined };
  }
  const questionPlaceholder = offersOptions(question)
    ? t("chat.askUser.replyPlaceholder")
    : t("chat.askUser.placeholder");
  return { placeholder: questionPlaceholder, questionPlaceholder };
};
