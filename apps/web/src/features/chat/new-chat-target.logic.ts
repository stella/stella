import {
  CHAT_CLOUD_RUN_TARGET,
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunTarget,
  type ChatRunTargetSource,
} from "@stll/api-contract/chat-run-target";

type NewChatRunTargetOptions = {
  runTarget?: ChatRunTarget | undefined;
  runTargetSource?: ChatRunTargetSource | undefined;
  anonymized: boolean;
};

/**
 * Where the server starts a chat that stores no place of its own, or `null`
 * for one that does. Anonymization belongs to the page, and stella anonymizes
 * only the turns its own models run: an anonymized chat takes a computer only
 * where its member chose one.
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
  return anonymized &&
    runTargetSource === CHAT_RUN_TARGET_SOURCE.available &&
    runTarget.kind === CHAT_RUN_TARGET_KIND.local
    ? CHAT_CLOUD_RUN_TARGET
    : runTarget;
};
