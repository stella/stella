import { describe, expect, test } from "bun:test";

import { userMessageFallbackText } from "@/components/chat/chat-thread-messages.logic";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import { buildChatTurnNavigationItems } from "@/routes/_protected.chat/-components/chat-turn-navigator.logic";

const textMessage = (
  id: string,
  role: "assistant" | "system" | "user",
  content: string,
): PersistedChatMessage => ({
  id,
  parts: [{ type: "text", content }],
  role,
});

const buildItems = (messages: readonly PersistedChatMessage[]) =>
  buildChatTurnNavigationItems({
    locale: "en",
    messages,
    toUserPlainText: userMessageFallbackText,
  });

describe("chat turn navigation items", () => {
  test("pairs each user prompt with the start of its assistant response", () => {
    const items = buildItems([
      textMessage("orphan", "assistant", "Earlier response"),
      textMessage("user-1", "user", "<p>Review the filing</p>"),
      textMessage("system-1", "system", "Internal status"),
      textMessage("assistant-1", "assistant", "The filing is complete."),
      textMessage("user-2", "user", "Check the deadline"),
    ]);

    expect(items).toEqual([
      {
        assistantPreview: "The filing is complete.",
        id: "user-1",
        questionNumber: 1,
        userAttachmentCount: 0,
        userPreview: "Review the filing",
      },
      {
        assistantPreview: null,
        id: "user-2",
        questionNumber: 2,
        userAttachmentCount: 0,
        userPreview: "Check the deadline",
      },
    ]);
  });

  test("the long thread list keeps the latest forty questions in reading order", () => {
    const items = buildChatTurnNavigationItems({
      limit: 40,
      locale: "en",
      messages: Array.from({ length: 42 }, (_, index) =>
        textMessage(String(index), "user", String(index)),
      ),
      toUserPlainText: userMessageFallbackText,
    });
    expect(items).toHaveLength(40);
    expect(items.at(0)?.id).toBe("2");
    expect(items.at(0)?.questionNumber).toBe(3);
    expect(items.at(-1)?.questionNumber).toBe(42);
    expect(items.at(-1)?.id).toBe("41");
  });

  test("counts file-only prompts and keeps previews bounded", () => {
    const longResponse = "answer ".repeat(100);
    const fileOnlyMessage: PersistedChatMessage = {
      id: "user-files",
      parts: [
        {
          type: "document",
          source: {
            type: "url",
            value: "stella://file::file_test123",
            mimeType: "application/pdf",
          },
        },
      ],
      role: "user",
    };

    const [item] = buildItems([
      fileOnlyMessage,
      textMessage("assistant-files", "assistant", longResponse),
    ]);

    expect(item?.userPreview).toBeNull();
    expect(item?.userAttachmentCount).toBe(1);
    expect(item?.assistantPreview?.endsWith("…")).toBe(true);
    expect(item?.assistantPreview?.length).toBe(281);
  });

  test("uses plain display text before bounding Markdown previews", () => {
    const longDestination = `https://example.com/${"path/".repeat(80)}`;
    const [item] = buildItems([
      textMessage(
        "user-markdown",
        "user",
        `# Review **the [filing](${longDestination})** in case_file_v2`,
      ),
      textMessage(
        "assistant-markdown",
        "assistant",
        `See [the **short answer**](${longDestination}) and _section 4_ in annex_file_2.`,
      ),
    ]);

    expect(item?.userPreview).toBe("Review the filing in case_file_v2");
    expect(item?.assistantPreview).toBe(
      "See the short answer and section 4 in annex_file_2.",
    );
  });

  test("shows only the ten most recent turns", () => {
    const messages = Array.from({ length: 12 }, (_, index) => {
      const number = index + 1;
      return [
        textMessage(`user-${number}`, "user", `Question ${number}`),
        textMessage(`assistant-${number}`, "assistant", `Answer ${number}`),
      ];
    }).flat();

    const items = buildItems(messages);

    expect(items).toHaveLength(10);
    expect(items.map(({ id }) => id)).toEqual([
      "user-3",
      "user-4",
      "user-5",
      "user-6",
      "user-7",
      "user-8",
      "user-9",
      "user-10",
      "user-11",
      "user-12",
    ]);
  });

  test("never splits grapheme clusters while bounding previews", () => {
    const emoji = "👩‍⚖️";
    const [item] = buildItems([
      textMessage("user-emoji", "user", emoji.repeat(181)),
    ]);

    expect(item?.userPreview).toBe(`${emoji.repeat(180)}…`);
  });

  test("drops an oversized grapheme before preview processing", () => {
    const oversizedGrapheme = `a${"\u0301".repeat(20_000)}`;
    const [item] = buildItems([
      textMessage("user-oversized-grapheme", "user", oversizedGrapheme),
    ]);

    expect(item?.userPreview).toBeNull();
  });
});
