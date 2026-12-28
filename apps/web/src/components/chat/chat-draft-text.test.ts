import type { JSONContent } from "@tiptap/core";
import { describe, expect, test } from "bun:test";

import { chatDraftDocPlainText } from "./chat-draft-text";

describe("chatDraftDocPlainText", () => {
  test("extracts typed paragraphs and hard breaks", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "First line" },
            { type: "hardBreak" },
            { type: "text", text: "Second line" },
          ],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "Next paragraph" }],
        },
      ],
    };

    expect(chatDraftDocPlainText(doc)).toBe(
      "First line\nSecond line\nNext paragraph",
    );
  });

  test("omits mention chips while keeping the person's own words", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Compare " },
            {
              type: "mention",
              attrs: {
                id: "ent-secret-1",
                label: "Confidential Settlement.docx",
                kind: "entity",
              },
            },
            { type: "text", text: " with my notes" },
          ],
        },
      ],
    };

    const text = chatDraftDocPlainText(doc);
    expect(text).toBe("Compare  with my notes");
    expect(text).not.toContain("Confidential Settlement");
    expect(text).not.toContain("ent-secret-1");
  });

  test("preserves pastedText inline nodes and doc-level pastedTextAttachments", () => {
    const doc: JSONContent = {
      type: "doc",
      attrs: {
        pastedTextAttachments: [
          {
            type: "pasted_text",
            id: "paste-2",
            text: "Attached clause excerpt.",
          },
        ],
      },
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Draft intro: " },
            {
              type: "pastedText",
              attrs: {
                text: "Long pasted legal analysis.",
                label: "Pasted 27 characters",
                source: "clipboard",
              },
            },
          ],
        },
      ],
    };

    expect(chatDraftDocPlainText(doc)).toBe(
      "Draft intro: Long pasted legal analysis.\nAttached clause excerpt.",
    );
  });

  test("returns empty string for empty or mention-only drafts", () => {
    expect(
      chatDraftDocPlainText({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "mention",
                attrs: { id: "ent-1", label: "Brief.docx" },
              },
            ],
          },
        ],
      }),
    ).toBe("");
  });
});
