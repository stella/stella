import {
  CHAT_RUN_TARGET_KIND,
  CHAT_RUN_TARGET_SOURCE,
  chatCloudRunTarget,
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
  permissions: "initial" | "preserve";
  anonymized: boolean;
};

/**
 * Where the server starts a chat that stores no place of its own, or `null`
 * for one that does. Anonymization belongs to the page, which the server's
 * read does not know. A held draft already carries its first send's permissions.
 */
export const newChatRunTarget = ({
  runTarget,
  runTargetSource,
  permissions,
  anonymized,
}: NewChatRunTargetOptions): ChatRunTarget | null => {
  if (runTargetSource === CHAT_RUN_TARGET_SOURCE.chat) {
    return null;
  }
  const target = newChatStartTarget({ anonymized, start: runTarget });
  if (permissions === "preserve") {
    return target;
  }
  return target.kind === CHAT_RUN_TARGET_KIND.cloud
    ? chatCloudRunTarget(AUTOMATIC_APPROVALS.cloud)
    : { ...target, approvals: AUTOMATIC_APPROVALS.local };
};
