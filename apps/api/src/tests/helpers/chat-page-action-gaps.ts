import type { ChatUserAction } from "@stll/api-contract/chat-user-actions";

/**
 * The chat page's actions no test drives through the web client against the
 * server yet. The list only shrinks (`chat-page-action-gaps` in
 * `scripts/ratchet.ts`): a new action gets a command or a test instead.
 */
export const CHAT_PAGE_ACTION_GAPS = [
  "allow-website-for-run",
  "answer-local-question",
  "check-saved-private-input",
  "continue-connector-request",
  "continue-paused-turn",
  "continue-private-input",
  "copy",
  "delete-thread",
  "edit-queued-message",
  "export",
  "hold-queue-for-message-edit",
  "improve-prompt",
  "load-older",
  "move-queued-message",
  "move-to-side",
  "open-created-document",
  "open-draft",
  "open-message-editor",
  "open-playbook",
  "pause-queue",
  "queue",
  "refresh-edited-answer",
  "remove-queued-message",
  "rename-thread",
  "replace-with-queued-message",
  "resend-without-anonymization",
  "resolve-draft",
  "resume-queue",
  "route-send",
  "send-queued-message-now",
  "submit-connector-request",
  "submit-private-input",
  "toggle-anonymization",
] as const satisfies readonly ChatUserAction[];

export type ChatPageActionGap = (typeof CHAT_PAGE_ACTION_GAPS)[number];
