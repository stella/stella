import {
  CHAT_RUN_TARGET_SOURCE,
  type ChatRunTarget,
  type ChatRunTargetSource,
  newChatStartTarget,
} from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";

export const AUTOMATIC_APPROVALS = {
  cloud: "full_auto",
  local: "auto",
} as const satisfies Record<ChatRunTarget["kind"], DesktopRunnerApprovalMode>;

type NewChatRunTargetOptions = {
  runTarget: ChatRunTarget;
  runTargetSource: ChatRunTargetSource;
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
  if (runTargetSource === CHAT_RUN_TARGET_SOURCE.chat) {
    return null;
  }
  return newChatStartTarget({ anonymized, start: runTarget });
};
