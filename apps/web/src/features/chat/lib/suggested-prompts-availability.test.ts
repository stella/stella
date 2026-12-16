import { describe, expect, test } from "bun:test";

import {
  resolveSuggestedPromptsAvailability,
  resolveSuggestedPromptsTurnOwner,
} from "@/features/chat/lib/suggested-prompts-availability";

const ELIGIBLE_INPUT = {
  editorIsEmpty: true,
  error: undefined,
  isGenerating: false,
  lastMessage: {
    id: "assistant-1",
    role: "assistant" as const,
    parts: [{ type: "text" as const, content: "Done" }],
  },
  turnAbandoned: false,
  turnOwner: "composer" as const,
};

describe("resolveSuggestedPromptsAvailability", () => {
  test("allows suggestions after a successful assistant turn", () => {
    expect(resolveSuggestedPromptsAvailability(ELIGIBLE_INPUT)).toEqual({
      status: "eligible",
      lastMessageId: "assistant-1",
    });
  });

  test("blocks suggestions after a failed assistant turn", () => {
    expect(
      resolveSuggestedPromptsAvailability({
        ...ELIGIBLE_INPUT,
        error: new Error("stream failed"),
      }),
    ).toEqual({ status: "blocked", reason: "error" });
  });

  test("uses the persisted terminal outcome after reload", () => {
    expect(
      resolveSuggestedPromptsAvailability({
        ...ELIGIBLE_INPUT,
        lastMessage: {
          ...ELIGIBLE_INPUT.lastMessage,
          metadata: {
            turnOutcome: {
              type: "failed",
              error: "provider_unavailable",
            },
          },
        },
      }),
    ).toEqual({ status: "blocked", reason: "terminal-outcome" });
  });

  test.each(["client-disconnected", "timeout"])(
    "blocks persisted %s interruptions after reload",
    (reason) => {
      expect(
        resolveSuggestedPromptsAvailability({
          ...ELIGIBLE_INPUT,
          lastMessage: {
            ...ELIGIBLE_INPUT.lastMessage,
            metadata: { turnOutcome: { type: "interrupted", reason } },
          },
        }),
      ).toEqual({ status: "blocked", reason: "terminal-outcome" });
    },
  );

  test.each(["superseded", "user-stop"])(
    "keeps persisted %s cancellations quiet and ineligible",
    (reason) => {
      expect(
        resolveSuggestedPromptsAvailability({
          ...ELIGIBLE_INPUT,
          lastMessage: {
            ...ELIGIBLE_INPUT.lastMessage,
            metadata: { turnOutcome: { type: "cancelled", reason } },
          },
        }),
      ).toEqual({ status: "blocked", reason: "terminal-outcome" });
    },
  );

  test("offers no follow-up on a turn paused on its budget", () => {
    expect(
      resolveSuggestedPromptsAvailability({
        ...ELIGIBLE_INPUT,
        lastMessage: {
          ...ELIGIBLE_INPUT.lastMessage,
          metadata: {
            turnOutcome: {
              type: "paused",
              reason: "tool-calls",
              toolCalls: 50,
            },
          },
        },
      }),
    ).toEqual({ status: "blocked", reason: "terminal-outcome" });
  });

  test("keeps persisted human interactions user-owned", () => {
    for (const interaction of [
      { type: "ask-user", toolCallId: "ask-1" },
      { type: "approval", toolCallId: "approval-1" },
    ] as const) {
      expect(
        resolveSuggestedPromptsAvailability({
          ...ELIGIBLE_INPUT,
          lastMessage: {
            ...ELIGIBLE_INPUT.lastMessage,
            metadata: {
              turnOutcome: { type: "awaiting-user", interaction },
            },
          },
        }),
      ).toEqual({ status: "blocked", reason: "terminal-outcome" });
    }
  });

  test("accepts explicit completion and only non-empty legacy turns", () => {
    expect(
      resolveSuggestedPromptsAvailability({
        ...ELIGIBLE_INPUT,
        lastMessage: {
          ...ELIGIBLE_INPUT.lastMessage,
          metadata: { turnOutcome: { type: "completed" } },
          parts: [],
        },
      }),
    ).toEqual({ status: "eligible", lastMessageId: "assistant-1" });
    expect(
      resolveSuggestedPromptsAvailability({
        ...ELIGIBLE_INPUT,
        lastMessage: { ...ELIGIBLE_INPUT.lastMessage, parts: [] },
      }),
    ).toEqual({ status: "blocked", reason: "terminal-outcome" });
  });

  test.each([
    [{ ...ELIGIBLE_INPUT, isGenerating: true }, "generating"],
    [{ ...ELIGIBLE_INPUT, turnAbandoned: true }, "terminal-outcome"],
    [{ ...ELIGIBLE_INPUT, editorIsEmpty: false }, "draft"],
    [{ ...ELIGIBLE_INPUT, lastMessage: null }, "no-assistant-turn"],
    [
      {
        ...ELIGIBLE_INPUT,
        lastMessage: {
          id: "user-1",
          role: "user" as const,
          parts: [{ type: "text" as const, content: "Next" }],
        },
      },
      "no-assistant-turn",
    ],
    [{ ...ELIGIBLE_INPUT, turnOwner: "ask-user" as const }, "turn-owned"],
    [{ ...ELIGIBLE_INPUT, turnOwner: "approval" as const }, "turn-owned"],
  ] as const)("blocks an ineligible chat state", (input, reason) => {
    expect(resolveSuggestedPromptsAvailability(input)).toEqual({
      status: "blocked",
      reason,
    });
  });
});

describe("resolveSuggestedPromptsTurnOwner", () => {
  const assistantMessage = {
    id: "assistant-1",
    role: "assistant" as const,
    parts: [{ type: "text" as const, content: "Done" }],
  };

  test("gives pending approvals precedence over the composer", () => {
    expect(
      resolveSuggestedPromptsTurnOwner({
        approvalPendingMessageId: "assistant-1",
        hasReopenedAskUser: false,
        lastMessage: assistantMessage,
      }),
    ).toBe("approval");
  });

  test("keeps pending and reopened clarifications user-owned", () => {
    const pendingAskUser = {
      ...assistantMessage,
      parts: [
        {
          type: "tool-call" as const,
          id: "ask-1",
          name: "ask-user" as const,
          arguments: "{}",
          state: "input-complete" as const,
        },
      ],
    };
    expect(
      resolveSuggestedPromptsTurnOwner({
        approvalPendingMessageId: null,
        hasReopenedAskUser: false,
        lastMessage: pendingAskUser,
      }),
    ).toBe("ask-user");
    expect(
      resolveSuggestedPromptsTurnOwner({
        approvalPendingMessageId: null,
        hasReopenedAskUser: true,
        lastMessage: assistantMessage,
      }),
    ).toBe("ask-user");
  });

  test("keeps a private credential request user-owned", () => {
    const pendingSecret = {
      ...assistantMessage,
      parts: [
        {
          type: "tool-call" as const,
          id: "secret-1",
          name: "request_secret" as const,
          arguments: "{}",
          input: {
            purpose: "Authenticate a connector request",
            kind: "token" as const,
            target: { type: "mcp-connector" as const, connectorSlug: "sample" },
          },
          state: "input-complete" as const,
        },
      ],
    };
    expect(
      resolveSuggestedPromptsTurnOwner({
        approvalPendingMessageId: null,
        hasReopenedAskUser: false,
        lastMessage: pendingSecret,
      }),
    ).toBe("secret");
  });

  test("keeps a pending connector request user-owned until it is answered", () => {
    const connectorCall = {
      type: "tool-call" as const,
      id: "connector-1",
      name: "connect_connector" as const,
      arguments: "{}",
      input: { connectorSlug: "sample", purpose: "Search the sample source" },
    };
    expect(
      resolveSuggestedPromptsTurnOwner({
        approvalPendingMessageId: null,
        hasReopenedAskUser: false,
        lastMessage: {
          ...assistantMessage,
          parts: [{ ...connectorCall, state: "input-complete" as const }],
        },
      }),
    ).toBe("connector");
    expect(
      resolveSuggestedPromptsTurnOwner({
        approvalPendingMessageId: null,
        hasReopenedAskUser: false,
        lastMessage: {
          ...assistantMessage,
          parts: [
            {
              ...connectorCall,
              state: "complete" as const,
              output: { status: "declined" as const, connectorSlug: "sample" },
            },
          ],
        },
      }),
    ).toBe("composer");
  });
});
