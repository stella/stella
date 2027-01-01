import { describe, expect, test } from "bun:test";

import type { Block } from "@stll/legal-ast/document-ast";

import { buildShardMatchRanges } from "@/features/library/library-find";

const paragraph = (text: string, plainText: string): Block => ({
  id: "b-0",
  anchorId: "b-0",
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText,
});

describe("find in a library section", () => {
  test("reads a stored block the way its page draws it", () => {
    const text = "Text j e p o v i n n ý text";
    const blocks = [paragraph(text, "Text jepovinný text")];
    expect(buildShardMatchRanges(blocks, "jepovinný")).toEqual({
      rangesByPieceId: {
        "b-0": [
          {
            type: "search",
            matchIndex: 0,
            start: text.indexOf("j"),
            end: text.indexOf(" text"),
          },
        ],
      },
      totalMatches: 1,
    });
    // A letter starts no word here but the joined one.
    expect(buildShardMatchRanges(blocks, "j").rangesByPieceId["b-0"]).toEqual([
      expect.objectContaining({
        start: text.indexOf("j"),
        end: text.indexOf(" text"),
      }),
    ]);
    expect(buildShardMatchRanges(blocks, "n").totalMatches).toBe(0);
  });

  test("finds the letters of a block stored with them apart", () => {
    const text = "Text j e p o v i n n ý text";
    const blocks = [paragraph(text, text)];
    expect(buildShardMatchRanges(blocks, "n").totalMatches).toBe(2);
  });

  test("reads each table cell on its own", () => {
    const cell = (text: string, plainText: string) => ({
      inlines: [{ type: "text" as const, text }],
      plainText,
    });
    const blocks: Block[] = [
      {
        id: "b-1",
        anchorId: "b-1",
        type: "table",
        rows: [[cell("j e p o v i n n ý", "jepovinný"), cell("text", "text")]],
        plainText: "jepovinný text",
      },
    ];
    expect(buildShardMatchRanges(blocks, "jepovinný").totalMatches).toBe(1);
    expect(buildShardMatchRanges(blocks, "n").totalMatches).toBe(0);
  });

  test("an empty query or section has no match", () => {
    expect(buildShardMatchRanges([], "text").totalMatches).toBe(0);
    expect(
      buildShardMatchRanges([paragraph("text", "text")], " ").totalMatches,
    ).toBe(0);
  });
});
