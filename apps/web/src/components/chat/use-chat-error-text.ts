import { useTranslations } from "use-intl";

import { aiErrorKindFromMessage } from "@stll/api-contract/ai-errors";
import { startedActionsText } from "@stll/api-contract/chat-started-actions";

import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import {
  getToolCallTitle,
  toolCallTitleText,
} from "@/components/chat/tool-call-title.logic";
import { localRunHarnessFromThrown } from "@/features/chat/chat-local-run-harness";
import { chatErrorTranslationKey } from "@/features/chat/chat-request-error";
import { harnessName } from "@/lib/ai-execution/harness-name";

type ChatErrorTextOptions = {
  /** The answer that failed, for what its turn did before it ended. */
  answer: ChatUIMessage | undefined;
  error: Error;
};

/** The failures that name the harness to the member, where it is known. */
const HARNESS_NAMED_KEYS = {
  "chat.localRun.errorPermissionsNotKept":
    "chat.localRun.errorPermissionsNotKeptBy",
  "chat.localRun.errorPermissionsChanged":
    "chat.localRun.errorPermissionsChangedBy",
} as const;

/** Why an answer failed; an empty one also says what its turn already did. */
export const useChatErrorText = () => {
  const t = useTranslations();
  return ({ answer, error }: ChatErrorTextOptions): string => {
    const started =
      answer?.role === "assistant" &&
      aiErrorKindFromMessage(error.message) === "empty_completion"
        ? startedActionsText(answer.parts, {
            title: (call) =>
              toolCallTitleText(getToolCallTitle(call), (key) => t(key)),
            delegated: () => t("chat.emptyReply.delegated"),
            // `Intl.ListFormat` would join by the formatting locale's words.
            list: (names) => names.join(", "),
            more: (values) => t("chat.emptyReply.more", values),
            done: (values) => t("chat.emptyReply.done", values),
            unknown: (values) => t("chat.emptyReply.unknown", values),
            mixed: (values) => t("chat.emptyReply.mixed", values),
          })
        : null;
    if (started !== null) {
      return started;
    }
    const key = chatErrorTranslationKey(error);
    const harness = localRunHarnessFromThrown(error);
    return harness !== null &&
      (key === "chat.localRun.errorPermissionsNotKept" ||
        key === "chat.localRun.errorPermissionsChanged")
      ? t(HARNESS_NAMED_KEYS[key], { harness: harnessName(harness) })
      : t(key);
  };
};
