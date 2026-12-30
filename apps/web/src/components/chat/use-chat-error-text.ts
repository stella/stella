import { useTranslations } from "use-intl";

import { aiErrorKindFromMessage } from "@stll/api-contract/ai-errors";
import { startedActionsText } from "@stll/api-contract/chat-started-actions";

import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import {
  getToolCallTitle,
  toolCallTitleText,
} from "@/components/chat/tool-call-title.logic";
import { chatErrorTranslationKey } from "@/features/chat/chat-request-error";
import { useFormatter } from "@/i18n/formatting-context";

type ChatErrorTextOptions = {
  /** The answer that failed, for what its turn did before it ended. */
  answer: ChatUIMessage | undefined;
  error: Error;
};

/** Why an answer failed; an empty one also says what its turn already did. */
export const useChatErrorText = () => {
  const t = useTranslations();
  const format = useFormatter();
  return ({ answer, error }: ChatErrorTextOptions): string => {
    const started =
      answer?.role === "assistant" &&
      aiErrorKindFromMessage(error.message) === "empty_completion"
        ? startedActionsText(answer.parts, {
            title: (call) =>
              toolCallTitleText(getToolCallTitle(call), (key) => t(key)),
            delegated: () => t("chat.emptyReply.delegated"),
            // Commas alone: a joining word would follow the formatting locale.
            list: (names) => format.list(names, { type: "unit" }),
            more: (values) => t("chat.emptyReply.more", values),
            done: (values) => t("chat.emptyReply.done", values),
            unknown: (values) => t("chat.emptyReply.unknown", values),
            mixed: (values) => t("chat.emptyReply.mixed", values),
          })
        : null;
    return started ?? t(chatErrorTranslationKey(error));
  };
};
