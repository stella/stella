import { describe, expect, test } from "bun:test";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";
import { buildCreateDocumentDownloadFileName } from "@stll/api-contract/chat-create-document";

import {
  chatMessageContentFromMessage,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { toSafeId } from "@/api/lib/branded-types";
import {
  getGeneratedDocumentDraftState,
  isReadyGeneratedDocumentDraft,
} from "@/api/lib/chat/created-draft";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

const messageId = toSafeId<"chatMessage">(
  "019fc8e2-dc58-7a48-94cb-40ff5e1f53ed",
);
const draftNamed = (name: string) => ({
  content: chatMessageContentFromMessage(
    toPersistableChatMessage({
      id: messageId,
      role: "assistant",
      parts: [
        {
          arguments: JSON.stringify({ name, source: "@doc" }),
          id: "tool-create-document-1",
          input: { name, source: "@doc" },
          name: "create-document",
          output: {
            destination: "draft",
            fileName: buildCreateDocumentDownloadFileName(name),
            success: true,
          },
          state: "complete",
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
          type: "tool-call",
        },
      ],
    }),
  ),
  id: messageId,
  role: "assistant" as const,
});
const persisted = draftNamed("Power of attorney");

describe("generated document draft boundary", () => {
  test("accepts only the server-persisted tool id and file name", () => {
    expect(
      isReadyGeneratedDocumentDraft({
        persistedContent: persisted.content,
        fileName: "Power of attorney.docx",
        toolCallId: "tool-create-document-1",
      }),
    ).toBe(true);
    expect(
      isReadyGeneratedDocumentDraft({
        persistedContent: persisted.content,
        fileName: "Other.docx",
        toolCallId: "tool-create-document-1",
      }),
    ).toBe(false);
    expect(
      isReadyGeneratedDocumentDraft({
        persistedContent: persisted.content,
        fileName: "Power of attorney.docx",
        toolCallId: "invented-tool",
      }),
    ).toBe(false);
  });

  test.each([
    "Power of attorney ",
    "Alfa s.r.o.",
    `${"a".repeat(249)} b`,
    "Q1/2027: summary",
  ])("a draft named %j is found by its cleaned upload name", (name) => {
    expect(
      isReadyGeneratedDocumentDraft({
        persistedContent: draftNamed(name).content,
        fileName: sanitizeFilename(buildCreateDocumentDownloadFileName(name)),
        toolCallId: "tool-create-document-1",
      }),
    ).toBe(true);
  });

  test("distinguishes a ready draft from its atomically saved replay", () => {
    expect(
      getGeneratedDocumentDraftState({
        persistedContent: persisted.content,
        fileName: "Power of attorney.docx",
        toolCallId: "tool-create-document-1",
      }),
    ).toEqual({
      locator: { partIndex: 0, persistenceVersion: 3 },
      status: "ready",
    });

    const savedMessage = toPersistableChatMessage({
      id: messageId,
      role: "assistant",
      parts: [
        {
          arguments: JSON.stringify({
            name: "Power of attorney",
            source: "@doc",
          }),
          id: "tool-create-document-1",
          input: { name: "Power of attorney", source: "@doc" },
          name: "create-document",
          output: {
            entityId: "entity-1",
            entityRef: "entity-1",
            fieldId: "field-1",
            fileName: "Power of attorney.docx",
            href: "#stella-entity=workspace-1:entity-1",
            matterRef: "workspace-1",
            mention:
              "[Power of attorney.docx](#stella-entity=workspace-1:entity-1)",
            success: true,
            workspaceId: "workspace-1",
          },
          state: "complete",
          metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
          type: "tool-call",
        },
      ],
    });
    expect(
      getGeneratedDocumentDraftState({
        persistedContent: chatMessageContentFromMessage(savedMessage),
        fileName: "Power of attorney.docx",
        toolCallId: "tool-create-document-1",
      }),
    ).toMatchObject({
      output: { entityId: "entity-1", fieldId: "field-1" },
      status: "saved",
    });
  });

  test("rejects malformed persisted content", () => {
    expect(
      getGeneratedDocumentDraftState({
        persistedContent: { data: [null], version: 3 },
        fileName: "Power of attorney.docx",
        toolCallId: "tool-create-document-1",
      }),
    ).toEqual({ status: "invalid" });
  });
});
