import { describe, expect, test } from "bun:test";

import type { FolioAIEditOperation } from "@stll/folio-react";

import { reviewOperationSkipReason } from "@/components/ai-suggestions/review-operation-utils";

describe("review operation no-op detection", () => {
  test("keeps style-only replaceBlock operations", () => {
    const operation = {
      blockId: "b-1",
      id: "op-1",
      styleId: "ClauseHeading1",
      text: "Existing heading",
      type: "replaceBlock",
    } satisfies FolioAIEditOperation;

    expect(
      reviewOperationSkipReason(
        operation,
        new Map([
          ["b-1", { id: "b-1", styleId: "Normal", text: "Existing heading" }],
        ]),
      ),
    ).toBeNull();
  });

  test("drops replaceBlock only when text and requested style are unchanged", () => {
    const operation = {
      blockId: "b-1",
      id: "op-1",
      styleId: "ClauseHeading1",
      text: "Existing heading",
      type: "replaceBlock",
    } satisfies FolioAIEditOperation;

    expect(
      reviewOperationSkipReason(
        operation,
        new Map([
          [
            "b-1",
            {
              id: "b-1",
              styleId: "ClauseHeading1",
              text: "Existing heading",
            },
          ],
        ]),
      ),
    ).toBe("noopOperation");
  });

  test("treats same-text replaceBlock without style override as a no-op", () => {
    const operation = {
      blockId: "b-1",
      id: "op-1",
      text: "Existing heading",
      type: "replaceBlock",
    } satisfies FolioAIEditOperation;

    expect(
      reviewOperationSkipReason(
        operation,
        new Map([
          ["b-1", { id: "b-1", styleId: "Normal", text: "Existing heading" }],
        ]),
      ),
    ).toBe("noopOperation");
  });
});

describe("review queue literal anchors", () => {
  const blockId = "b-1";
  const blocks = new Map([[blockId, { id: blockId, text: "fee and fee aaa" }]]);
  const comment = {
    id: "comment",
    type: "commentOnBlock",
    blockId,
    comment: { text: "Check this" },
  } satisfies FolioAIEditOperation;
  test("missing anchors take precedence over no-op detection", () => {
    for (const text of ["", "replacement"]) {
      const operations = [
        comment,
        {
          id: "literal",
          type: "replaceInBlock",
          blockId,
          find: "same",
          replace: "same",
        },
        { id: "block", type: "replaceBlock", blockId, text },
        {
          id: "range",
          type: "replaceRange",
          range: {
            type: "textRange",
            story: "main",
            blockId,
            startOffset: 0,
            endOffset: 4,
            selectedTextHash: "hash",
          },
          replace: text,
        },
      ] satisfies FolioAIEditOperation[];
      for (const operation of operations) {
        expect(reviewOperationSkipReason(operation, new Map())).toBe(
          "missingBlock",
        );
      }
    }
  });
  test("requires one exact match, including overlapping occurrences", () => {
    for (const [needle, expected] of [
      ["fee", "ambiguousFind"],
      ["aa", "ambiguousFind"],
      ["Fee", "missingFind"],
      ["and fee", null],
    ] as const) {
      expect(
        reviewOperationSkipReason(
          {
            id: "edit",
            type: "replaceInBlock",
            blockId,
            find: needle,
            replace: "cost",
          },
          blocks,
        ),
      ).toBe(expected);
      expect(
        reviewOperationSkipReason({ ...comment, quote: needle }, blocks),
      ).toBe(expected);
    }
  });
  test("distinguishes an unquoted block comment from a missing target", () => {
    expect(reviewOperationSkipReason(comment, blocks)).toBeNull();
    expect(
      reviewOperationSkipReason({ ...comment, quote: "fee" }, new Map()),
    ).toBe("missingBlock");
  });
});
