import { describe, expect, test } from "bun:test";

import {
  OUTLOOK_AI_FROM_MAX_CHARS,
  OUTLOOK_AI_INPUT_MAX_CHARS,
  OUTLOOK_AI_INTENT_MAX_CHARS,
  OUTLOOK_AI_SUBJECT_MAX_CHARS,
} from "@stll/api-contract/outlook-ai";

import {
  buildAIAskRequest,
  buildAIDraftRequest,
  buildAISummaryRequest,
} from "@/hooks/ai-request.logic";
import type { MailSnapshot } from "@/types";

const snapshot = {
  attachments: { items: [], status: "available" },
  bcc: [],
  bodyHtml: "",
  bodyText: "a".repeat(OUTLOOK_AI_INPUT_MAX_CHARS),
  cc: [],
  conversationId: null,
  draftKind: "reply",
  fieldsKey: "",
  fileSupport: { source: "rebuilt", status: "available" },
  from: null,
  internetMessageId: null,
  itemInstanceKey: "instance",
  itemId: null,
  mode: "read",
  sentAt: null,
  subject: "Subject",
  to: [],
  userEmail: null,
} satisfies MailSnapshot;

describe("Outlook AI request bodies", () => {
  test("preserves summary text at the boundary and truncates overlong text", () => {
    const atLimit = "a".repeat(OUTLOOK_AI_INPUT_MAX_CHARS);
    const overLimit = `${atLimit}b`;

    expect(buildAISummaryRequest({ text: atLimit }).text).toBe(atLimit);
    expect(buildAISummaryRequest({ text: overLimit }).text).toBe(atLimit);
  });

  test("preserves draft body at the boundary and truncates overlong body", () => {
    const overLimitSnapshot = {
      ...snapshot,
      bodyText: `${snapshot.bodyText}b`,
    };

    expect(
      buildAIDraftRequest({ intent: "Reply", snapshot }).originalBody,
    ).toBe(snapshot.bodyText);
    expect(
      buildAIDraftRequest({
        intent: "Reply",
        snapshot: overLimitSnapshot,
      }).originalBody,
    ).toBe(snapshot.bodyText);
  });

  test("keeps the subject and sender within the endpoint's limits", () => {
    const request = buildAIDraftRequest({
      intent: "Reply",
      snapshot: {
        ...snapshot,
        subject: "s".repeat(OUTLOOK_AI_SUBJECT_MAX_CHARS + 1),
        from: {
          email: `${"a".repeat(OUTLOOK_AI_FROM_MAX_CHARS)}@x.test`,
          name: "",
        },
      },
    });
    expect(request.originalSubject).toHaveLength(OUTLOOK_AI_SUBJECT_MAX_CHARS);
    expect(request).not.toHaveProperty("originalFrom");
  });
});

describe("buildAIAskRequest", () => {
  test("sends the question with the email and the matter when one is known", () => {
    const body = buildAIAskRequest({
      question: "q".repeat(OUTLOOK_AI_INTENT_MAX_CHARS + 10),
      snapshot,
      workspaceId: "workspace-1",
    });
    expect(body.question).toHaveLength(OUTLOOK_AI_INTENT_MAX_CHARS);
    expect(body.originalBody).toHaveLength(OUTLOOK_AI_INPUT_MAX_CHARS);
    expect(body.originalSubject).toBe("Subject");
    expect(body).toMatchObject({ workspaceId: "workspace-1" });
  });

  test("leaves the matter out when none is known", () => {
    const body = buildAIAskRequest({
      question: "When?",
      snapshot,
      workspaceId: null,
    });
    expect("workspaceId" in body).toBe(false);
  });
});
