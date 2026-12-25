import {
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunTarget,
  type ChatRunTargetSource,
  newChatStartTarget,
} from "@stll/api-contract/chat-run-target";

type NewChatRunTargetOptions = {
  runTarget?: ChatRunTarget | undefined;
  runTargetSource?: ChatRunTargetSource | undefined;
  anonymized: boolean;
};

/**
 * Where the server starts a chat that stores no place of its own, or `null`
 * for one that does. Anonymization belongs to the page, which the server's
 * read does not know.
 */
export const newChatRunTarget = ({
  runTarget,
  runTargetSource,
  anonymized,
}: NewChatRunTargetOptions): ChatRunTarget | null => {
  if (
    runTarget === undefined ||
    runTargetSource === undefined ||
    runTargetSource === CHAT_RUN_TARGET_SOURCE.chat
  ) {
    return null;
  }
  return newChatStartTarget({ anonymized, start: runTarget });
};
