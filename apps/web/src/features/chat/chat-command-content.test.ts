import { describe, expect, test } from "bun:test";

import type { ChatSendRequest } from "@stll/api-contract";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { toChatThreadId } from "@/lib/chat-thread-ref";
import { toSafeId } from "@/lib/safe-id";

import { chatCommandOf } from "./chat-command-content";

const messageId = (last: string) =>
  toSafeId<"chatMessage">(`018f0000-0000-7000-8000-00000000000${last}`);

const MESSAGE: PersistedChatMessage = {
  id: messageId("1"),
  createdAt: new Date(0),
  parts: [{ type: "text", content: "Summarise the lease" }],
  role: "user",
};

const REQUEST = {
  browserExtension: { protocolVersion: 1, status: "checking" },
  expectedThread: "new",
  message: { id: messageId("1"), parts: [], role: "user" },
  runId: "run-1",
  sendMode: "rawOverride",
  threadId: toChatThreadId("thread-1"),
} satisfies ChatSendRequest;

const contentOf = (
  message: PersistedChatMessage,
  request: ChatSendRequest = REQUEST,
) => chatCommandOf(message, request).content;

describe("what a message's command says", () => {
  const said = contentOf(MESSAGE);

  test("is the same for another try, whatever that renews", () => {
    expect(
      contentOf(
        { ...MESSAGE, createdAt: new Date(1), id: messageId("2") },
        {
          ...REQUEST,
          browserExtension: { protocolVersion: 1, status: "not-installed" },
          expectedThread: "stored",
          runId: "run-2",
        },
      ),
    ).toBe(said);
  });

  const matter = toSafeId<"workspace">("workspace-1");
  test.each([
    { ...REQUEST, sendMode: "anonymized" },
    { ...REQUEST, threadId: toChatThreadId("thread-2") },
    { ...REQUEST, workspaceId: matter },
    { ...REQUEST, contextMatterIds: [matter] },
    { ...REQUEST, runTarget: { approvals: "ask", kind: "cloud" } },
    { ...REQUEST, editApplyMode: "auto" },
    {
      ...REQUEST,
      activeDecision: { decisionId: toSafeId<"caseLawDecision">("decision-1") },
    },
    {
      ...REQUEST,
      activeTemplate: {
        fileName: "Lease",
        templateId: toSafeId<"template">("template-1"),
      },
    },
  ] satisfies ChatSendRequest[])(
    "tells apart the same words sent as %j",
    (request) => {
      expect(contentOf(MESSAGE, request)).not.toBe(said);
    },
  );

  test("tells apart other words and other metadata", () => {
    expect(
      contentOf({
        ...MESSAGE,
        parts: [{ type: "text", content: "Summarise the annex" }],
      }),
    ).not.toBe(said);
    expect(
      contentOf({
        ...MESSAGE,
        metadata: { docxEditPreferences: { editApplyMode: "auto" } },
      }),
    ).not.toBe(said);
  });

  test("shows as the message it adds", () => {
    expect(chatCommandOf(MESSAGE, REQUEST).showsAs).toEqual([MESSAGE.id]);
  });
});

describe("what an answer's command says", () => {
  const asked = (approved?: boolean): PersistedChatMessage => ({
    id: messageId("3"),
    parts: [
      { type: "text", content: "May I?" },
      {
        type: "tool-call",
        id: "call-1",
        name: "delete_document",
        arguments: "{}",
        approval: {
          id: engineApprovalId("call-1"),
          needsApproval: true,
          ...(approved === undefined ? {} : { approved }),
        },
        state: "approval-responded",
      },
    ],
    role: "assistant",
  });
  const answer = {
    ...REQUEST,
    message: { id: messageId("3"), parts: [], role: "assistant" },
    parentRunId: "run-0",
    resume: [{ interruptId: "approval_call-1", status: "resolved" }],
  } satisfies ChatSendRequest;

  test("is the answer itself, whichever interrupts the try resolves", () => {
    const said = contentOf(asked(true), answer);
    expect(contentOf(asked(true), { ...REQUEST, runId: "run-2" })).toBe(said);
    expect(contentOf(asked(false), answer)).not.toBe(said);
  });

  test("shows as the questions it answers", () => {
    const answered = asked(true);
    expect(chatCommandOf(answered, REQUEST).showsAs).toEqual([
      `${answered.id}/call-1`,
    ]);
    expect(chatCommandOf(asked(), REQUEST).showsAs).toEqual([]);
  });
});
