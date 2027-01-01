import type { Editor, EditorEvents } from "@tiptap/core";
import { useTranslations } from "use-intl";

import type { ChatUndelivered } from "@stll/api-contract/chat-command";
import { CHAT_SEND_QUEUES_INSTEAD_CODE } from "@stll/api-contract/chat-queue";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import { useLayoutSyncEffect } from "@stll/ui/effects";

import { updateCarriesDraftEcho } from "@/components/chat-editor-echo";
import { isChatChangedRefusal } from "@/features/chat/chat-request-error";
import { chatRefusal } from "@/lib/errors/api";

export const draftNoticeKey = (error: Error, delivery: ChatUndelivered) => {
  const refusal = chatRefusal(error);
  if (refusal?.code === PAGE_MEMBER_CHANGED_CODE) {
    return "page";
  }
  // A busy turn can be the first attempt itself. No corrective action
  // is available until delivery is known.
  if (
    delivery === "unknown" &&
    Object.values(CHAT_SEND_QUEUES_INSTEAD_CODE).some(
      (code) => code === refusal?.code,
    )
  ) {
    return "sendDraftUnknown";
  }
  if (isChatChangedRefusal(error)) {
    return delivery === "unknown" ? "sendDraftUnknown" : "sendDraftRefused";
  }
  // Even an uncertain retry can have an actionable refusal.
  if (
    refusal?.status === 403 ||
    refusal?.status === 401 ||
    (refusal?.code &&
      (delivery === "unknown" || refusal.code !== "usage_limit_exceeded"))
  ) {
    return undefined;
  }
  if (delivery === "unknown") {
    return "sendDraftUnknown";
  }
  if (refusal?.code === "usage_limit_exceeded") {
    return "sendDraftLimit";
  }
  return "sendDraftRefused";
};

export type DraftNotice = {
  key: Exclude<ReturnType<typeof draftNoticeKey>, "page" | undefined>;
  dismiss: () => void;
};

export const useDraftNotice = (
  notice: DraftNotice | undefined,
  editor: Editor | null,
) => {
  const t = useTranslations("chat");
  useLayoutSyncEffect(() => {
    if (!notice || !editor) {
      return undefined;
    }
    const edited = ({
      transaction,
      appendedTransactions,
    }: EditorEvents["update"]) => {
      const changes = [transaction, ...appendedTransactions];
      if (
        !updateCarriesDraftEcho(changes) &&
        changes.some((change) => change.docChanged)
      ) {
        notice.dismiss();
      }
    };
    editor.on("update", edited);
    return () => {
      editor.off("update", edited);
    };
  }, [notice, editor]);
  return notice && t(notice.key);
};
