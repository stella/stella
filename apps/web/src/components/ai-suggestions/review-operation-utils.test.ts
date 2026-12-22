import { describe, expect, test } from "bun:test";

import {
  createFolioAIEditSnapshot,
  createFolioAITextRangeHandle,
} from "@stll/folio-core/ai-edits";
import { schema } from "@stll/folio-core/prosemirror";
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
        {},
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
        {},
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
        {},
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
        expect(reviewOperationSkipReason(operation, new Map(), {})).toBe(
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
          {},
        ),
      ).toBe(expected);
      expect(
        reviewOperationSkipReason({ ...comment, quote: needle }, blocks, {}),
      ).toBe(expected);
    }
  });
  test("distinguishes an unquoted block comment from a missing target", () => {
    expect(reviewOperationSkipReason(comment, blocks, {})).toBeNull();
    expect(
      reviewOperationSkipReason({ ...comment, quote: "fee" }, new Map(), {}),
    ).toBe("missingBlock");
  });
});

test("only the target block's snapshot hash can satisfy a review precondition", () => {
  const snapshot = createFolioAIEditSnapshot(
    schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "A1" }, [schema.text("Fee")]),
      schema.node("paragraph", { paraId: "B2" }, [schema.text("Term")]),
    ]),
  );
  const blocks = new Map(snapshot.blocks.map((block) => [block.id, block]));
  const blockId = "A1";
  const target = snapshot.anchors[blockId];
  const other = snapshot.anchors["B2"];
  const range = createFolioAITextRangeHandle({
    blockId,
    text: "Fee",
    startOffset: 0,
    endOffset: 3,
  });
  if (!target || !other || !range) {
    expect.unreachable("Expected both paragraph anchors");
  }
  const operations = [
    { type: "replaceBlock", blockId, text: "Cost", id: "whole" },
    {
      type: "replaceInBlock",
      blockId,
      find: "Fee",
      replace: "Cost",
      id: "part",
    },
    { type: "deleteBlock", blockId, id: "delete" },
    { type: "insertAfterBlock", blockId, id: "insert", text: "After" },
    {
      type: "commentOnBlock",
      blockId,
      comment: { text: "Check" },
      id: "comment",
    },
    {
      type: "replaceRange",
      range,
      replace: "Cost",
      id: "range",
    },
  ] satisfies FolioAIEditOperation[];
  for (const operation of operations) {
    expect(
      reviewOperationSkipReason(operation, blocks, snapshot.anchors),
    ).toBeNull();
    for (const blockContentHash of [
      target.contentHash,
      other.contentHash,
      "0123456789abcdef0123456789abcdef",
    ]) {
      const proposed = { ...operation, precondition: { blockContentHash } };
      expect(
        reviewOperationSkipReason(proposed, blocks, snapshot.anchors),
      ).toBe(
        blockContentHash === target.contentHash ? null : "preconditionFailed",
      );
      expect(reviewOperationSkipReason(proposed, blocks, {})).toBe(
        "preconditionFailed",
      );
    }
  }
});

test("selected text must still match its own range within a valid block", () => {
  const blockId = "A1";
  const text = "Fee 💡 due";
  const range = createFolioAITextRangeHandle({
    blockId,
    text,
    startOffset: 4,
    endOffset: 6,
  });
  if (!range) {
    expect.unreachable("Expected a complete character");
  }
  const blocks = new Map([[blockId, { id: blockId, text }]]);
  for (const op of [
    { type: "replaceRange", id: "edit", range, replace: "now" },
    { type: "commentOnRange", id: "note", range, comment: { text: "Review" } },
  ] satisfies FolioAIEditOperation[]) {
    expect(reviewOperationSkipReason(op, blocks, {})).toBeNull();
    for (const stale of [
      { ...range, startOffset: 0, endOffset: 3 },
      { ...range, startOffset: 5 },
      { ...range, endOffset: text.length + 1 },
      { ...range, selectedTextHash: "h00000001" },
    ]) {
      expect(
        reviewOperationSkipReason({ ...op, range: stale }, blocks, {}),
      ).toBe("staleRange");
    }
  }
});
