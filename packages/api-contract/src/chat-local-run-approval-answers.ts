import { panic } from "better-result";

import type { ChatLocalRunApprovalAsk } from "./chat-local-run-request";
import { requiresPerCallChatApproval } from "./chat-secret";
import {
  CHAT_TOOL_GRANT_SCOPES,
  type ChatToolGrantScope,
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
  ChatLocalRunApprovalAsk,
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

/**
 * The approvals of its tool a card may store with the answer, on the web and
 * the phone alike, and the only ones that may answer it: for a tool the grant
 * policy lets one cover, named by the harness itself, in a run that takes a
 * single approval. A name the agent wrote never stands for a tool here.
 */
export const localRunGrantScopes = ({
  decisions,
  toolName,
  toolNamedBy,
}: Pick<
  ChatLocalRunApprovalAsk,
  "decisions" | "toolName" | "toolNamedBy"
>): readonly ChatToolGrantScope[] =>
  toolNamedBy === "harness" &&
  toolName !== null &&
  decisions.includes("approve") &&
  isGrantableChatTool(toolName) &&
  !requiresPerCallChatApproval(toolName)
    ? CHAT_TOOL_GRANT_SCOPES
    : [];

/**
 * What a card offers beside a denial: the action once; it in the rest of the
 * conversation, by a stored approval of its tool where one may be stored
 * (`grant`), else by the run's own answer (`run`); and a stored approval in
 * every conversation. `storable` is what this member may store at all.
 */
export const localRunApprovalOffers = (
  ask: Pick<ChatLocalRunApprovalAsk, "decisions" | "toolName" | "toolNamedBy">,
  storable: readonly ChatToolGrantScope[],
) => {
  const answers = localRunApprovalAnswers(ask);
  const scopes = localRunGrantScopes(ask).filter((scope) =>
    storable.includes(scope),
  );
  const byRun = answers.includes("approve_for_session") ? "run" : null;
  return {
    once: answers.includes("approve"),
    conversation: scopes.includes("conversation") ? "grant" : byRun,
    always: scopes.includes("always"),
  } as const;
};

/**
 * The answers the run gets from what a card offers: storing an approval lets
 * the run do its one action, so only the run's own answer for the
 * conversation gives what the run would keep.
 */
export const localRunAnswersSent = ({
  once,
  conversation,
  always,
}: ReturnType<
  typeof localRunApprovalOffers
>): readonly ChatLocalRunApprovalAnswer[] => [
  ...(once || always || conversation === "grant" ? (["approve"] as const) : []),
  ...(conversation === "run" ? (["approve_for_session"] as const) : []),
];
