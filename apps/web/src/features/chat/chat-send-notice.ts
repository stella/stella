import type { ChatUndelivered } from "@stll/api-contract/chat-command";

import { chatErrorTranslationKey } from "@/features/chat/chat-request-error";
import { getTranslator } from "@/i18n/translator";
import { chatRefusal } from "@/lib/errors/api";
import type { APIError } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";

/** The way out a refused send offers on its notice, if the refusal has one. */
export type ChatSendRefusalAction = (
  refusal: APIError,
) => { label: string; onClick: () => void } | undefined;

type NotifyChatNotSentOptions = {
  error: Error;
  refusalAction: ChatSendRefusalAction | undefined;
  /** Whether the server may have the message all the same. */
  undelivered: ChatUndelivered | undefined;
};

/**
 * Says why a message was not sent, while the composer holds it again: in the
 * words the thread used for a failed request. Of one that may have arrived all
 * the same it says that too, whatever failed.
 */
export const notifyChatNotSent = ({
  error,
  refusalAction,
  undelivered,
}: NotifyChatNotSentOptions): void => {
  const t = getTranslator();
  const unconfirmed =
    undelivered === "unknown"
      ? { description: t("chat.replyKept.messageUnconfirmed") }
      : {};
  // The server's refusal is found beneath the transport's wrapping: its
  // message, as the thread showed it, unless a notice of its own (an expired
  // session, an admission refusal) says more.
  const refusal = chatRefusal(error);
  if (refusal !== null) {
    const action = refusalAction?.(refusal);
    notifyUserError(
      refusal,
      refusal.message,
      action === undefined
        ? unconfirmed
        : {
            ...unconfirmed,
            action: { label: action.label, onClick: action.onClick },
          },
    );
    return;
  }
  const copy = chatErrorTranslationKey(error);
  if (copy === "chat.sendError") {
    notifyUserError(error, t(copy), unconfirmed);
  } else {
    notifyUserProblem("chat-send", t(copy), unconfirmed);
  }
};
