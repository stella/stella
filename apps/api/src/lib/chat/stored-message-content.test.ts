import { describe, expect, test } from "bun:test";

import { CHAT_TOOL_EXECUTOR_METADATA_KEY } from "@stll/api-contract/chat";

import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import type { ChatPart } from "@/api/handlers/chat/types";
import { withStoredMarks } from "@/api/lib/chat/stored-message-content";

type CreatedOutput = NonNullable<
  Extract<ChatPart, { name: "create-document"; type: "tool-call" }>["output"]
>;

const INPUT = { name: "Lease", source: "Lease" };
const DRAFT = {
  success: true,
  destination: "draft",
  fileName: "Lease.docx",
} as const;
const SAVED = {
  success: true,
  entityId: "entity-1",
  entityRef: "entity-1",
  fieldId: "field-1",
  fileName: "Lease.docx",
  href: "/workspaces/matter-1",
  matterRef: "matter-1",
  mention: "[Lease.docx](/workspaces/matter-1)",
  workspaceId: "matter-1",
} as const;
const UNDONE = { at: "2026-12-30T10:00:00.000Z" };

const created = (output: CreatedOutput, id = "call-1") =>
  ({
    type: "tool-call",
    metadata: { [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client" },
    id,
    name: "create-document",
    arguments: JSON.stringify(INPUT),
    input: INPUT,
    state: "complete",
    output,
  }) satisfies ChatPart;
const text = (content: string) =>
  ({ type: "text", content }) satisfies ChatPart;

const content = (data: readonly ChatPart[]) =>
  toPersistedChatMessageContentV3({ data: [...data] });

describe("the marks a stored message keeps", () => {
  test("a draft saved meanwhile stays saved beside the new text", () => {
    expect(
      withStoredMarks({
        stored: content([created(SAVED), text("Earlier")]),
        next: content([text("Now"), created(DRAFT)]),
      }),
    ).toEqual(content([text("Now"), created(SAVED)]));
  });

  test.each([
    { kept: "a call the message no longer has", next: [text("Now")] },
    { kept: "another call's draft", next: [created(DRAFT, "call-2")] },
    {
      kept: "a call that failed",
      next: [created({ success: false, message: "No room" })],
    },
    {
      kept: "a document saved under another name",
      next: [created({ ...SAVED, entityId: "entity-2" })],
    },
  ])("$kept is stored as written", ({ next }) => {
    expect(
      withStoredMarks({
        stored: content([created(SAVED)]),
        next: content(next),
      }),
    ).toEqual(content(next));
  });

  test("files put back stay so, beside the new metadata", () => {
    const stored = { ...content([]), metadata: { localFilesUndone: UNDONE } };
    const next = {
      ...content([text("Now")]),
      metadata: { turnOutcome: { type: "completed" } } as const,
    };

    expect(withStoredMarks({ stored, next })).toEqual({
      ...next,
      metadata: { ...next.metadata, localFilesUndone: UNDONE },
    });
    expect(withStoredMarks({ stored: content([]), next })).toEqual(next);
  });
});
