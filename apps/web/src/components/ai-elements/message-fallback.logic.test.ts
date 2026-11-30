import { describe, expect, test } from "bun:test";

import { messageFallbackSegments } from "@/components/ai-elements/message-fallback.logic";

const ENTITY_HREF =
  "#stella-entity=f5972355-6fa5-4053-a018-087f887503d5:01a0a9b8-f8b1-719a-81fe-e27eddcb3a6c";

describe("messageFallbackSegments", () => {
  test("keeps a sent matter file a reference with its unescaped label", () => {
    expect(
      messageFallbackSegments(
        `vyjdi z [podklad\\_ZK (ID 2 035)\\_v2.docx](${ENTITY_HREF}) a nového TS`,
      ),
    ).toEqual([
      { type: "text", text: "vyjdi z " },
      {
        type: "reference",
        href: ENTITY_HREF,
        label: "podklad_ZK (ID 2 035)_v2.docx",
        key: `${ENTITY_HREF}#0`,
      },
      { type: "text", text: " a nového TS" },
    ]);
  });

  test("drops Markdown delimiters and plain link destinations", () => {
    expect(
      messageFallbackSegments(
        "## **Drafting options**\nUse `create-document` or [a template](https://example.test).",
      ),
    ).toEqual([
      {
        type: "text",
        text: "Drafting options\n\nUse create-document or a template.",
      },
    ]);
  });

  test("reads TipTap markup as its text", () => {
    expect(
      messageFallbackSegments("<p>Compare <strong>a</strong> &lt; b</p>"),
    ).toEqual([{ type: "text", text: "Compare a < b" }]);
  });

  test("an inline HTML break keeps its line break", () => {
    expect(messageFallbackSegments("First<br>Second")).toEqual([
      { type: "text", text: "First\nSecond" },
    ]);
  });

  test("an HTML block between paragraphs is spaced by the block break alone", () => {
    expect(messageFallbackSegments("Before\n\n<p>Middle</p>\n\nAfter")).toEqual(
      [{ type: "text", text: "Before\n\nMiddle\n\nAfter" }],
    );
  });

  test("an unclosed link stays the text it was written as", () => {
    const malformed = `[label](${"destination".repeat(1000)}`;

    expect(messageFallbackSegments(malformed)).toEqual([
      { type: "text", text: malformed },
    ]);
  });
});
