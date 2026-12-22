import type { ComponentProps } from "react";

import type { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { NO_QUESTION_ANSWERS } from "@/features/chat/chat-question-answers";
import { toChatThreadId } from "@/lib/chat-thread-ref";

/**
 * The approval context every chat-thread render test provides: no grants,
 * inert handlers, and a private-input target that is not saved. One value,
 * so a field the context gains is added here once rather than in each test.
 */
const ignore = () => undefined;

export const testChatApprovalContextValue = {
  activeOrganizationId: "test-active-organization",
  threadRef: {
    scope: "global",
    threadId: toChatThreadId("00000000-0000-7000-8000-0000000000f2"),
  },
  questionAnswers: NO_QUESTION_ANSWERS,
  approvalIdsAwaitedAtOpen: new Set(),
  alwaysApprovedTools: new Set(),
  conversationApprovedTools: new Set(),
  confirmStoredApprovalGrant: async () => await Promise.resolve(false),
  handleAllowInConversation: ignore,
  handleAlwaysAllow: ignore,
  handleApprove: ignore,
  handleApproveForRun: ignore,
  handleDeny: ignore,
  continueRequestSecret: async () => await Promise.resolve(),
  continueConnectConnector: async () => await Promise.resolve(),
  handleConnectConnector: async () =>
    await Promise.resolve({ status: "declined", connectorSlug: "test" }),
  handleRequestSecret: async () =>
    await Promise.resolve({
      status: "declined",
      target: { type: "mcp-connector", connectorSlug: "test" },
    }),
  secretAvailabilityKey: "test-thread",
  resolveSecretTarget: async () =>
    await Promise.resolve({
      available: false,
      connector: {
        connectionId: "sample-connection",
        displayName: "Sample connector",
        host: "sample.test",
        responseDisposition: "normal",
      },
    }),
} satisfies ComponentProps<typeof ChatApprovalContext>["value"];
