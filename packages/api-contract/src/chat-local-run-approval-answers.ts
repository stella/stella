import { panic } from "better-result";

import type { ChatLocalRunRequestAsk } from "./chat-local-run-request";
import {
  isApprovalGatedBuiltInChatTool,
  isGrantableChatTool,
} from "./chat-tool-grants";
import { DESKTOP_RUNNER_APPROVAL_DECISIONS } from "./desktop-runner-answers";

export type ChatLocalRunApprovalAnswer =
  (typeof DESKTOP_RUNNER_APPROVAL_DECISIONS)[number];

/** A stella tool that is approved one call at a time, whoever asks. */
const isApprovedOnce = (toolName: string | null) =>
  toolName !== null &&
  isApprovalGatedBuiltInChatTool(toolName) &&
  !isGrantableChatTool(toolName);

/**
 * The answers a card offers to an approval a run asks for, on the web and the
 * phone alike. The run takes only the ones it named, and the grant policy may
 * leave out some of those, never add one. A denial is always there: it needs
 * nothing of the run but to go on without the step.
 */
export const localRunApprovalAnswers = ({
  decisions,
  toolName,
}: Pick<
  Extract<ChatLocalRunRequestAsk, { kind: "approval" }>,
  "decisions" | "toolName"
>): readonly ChatLocalRunApprovalAnswer[] =>
  DESKTOP_RUNNER_APPROVAL_DECISIONS.filter((answer) => {
    switch (answer) {
      case "approve":
        return decisions.includes(answer);
      case "approve_for_session":
        return decisions.includes(answer) && !isApprovedOnce(toolName);
      case "deny":
        return true;
      default:
        answer satisfies never;
        return panic("Unknown approval answer");
    }
  });
