import { describe, expect, test } from "bun:test";
import { ok } from "node:assert";

import { REVIEW_REPLACEMENTS } from "@stll/api-contract/review-replacements";
import { createFolioAIEditSnapshot } from "@stll/folio-core/ai-edits";
import { schema } from "@stll/folio-core/prosemirror";

import { parsePersistedDocxEdit } from "@/components/docx/operation-payload";

import {
  buildFolioReviewDecorations,
  resolveFolioReviewFocusId,
} from "./review-folio-decorations";
import type { ReviewSuggestion } from "./review-store";

const doc = schema.node("doc", undefined, [
  schema.node("paragraph", { paraId: "A1" }, [
    schema.text("Pay within 30 days."),
  ]),
]);
const snapshot = createFolioAIEditSnapshot(doc);

const suggestion = (
  patch: Partial<ReviewSuggestion> = {},
): ReviewSuggestion => ({
  applyMode: null,
  area: "Payment",
  blockId: "A1",
  id: "suggestion-1",
  origin: "chat",
  pendingOperation: {
    blockId: "A1",
    find: "30 days",
    id: "suggestion-1",
    replace: "45 days",
    type: "replaceInBlock",
  },
  preview: {
    after: "45 days",
    before: "30 days",
    contextAfter: ".",
    contextBefore: "Pay within ",
    type: "replaceInBlock",
  },
  revisionIds: null,
  severity: "high",
  snapshot,
  status: "pending",
  summary: "Extend the payment period",
  type: "replaceInBlock",
  proposalBatchId: "proposal-1",
  undoHandle: null,
  ...patch,
});

describe("buildFolioReviewDecorations", () => {
  test("shows the exact original and replacement for pending text edits", () => {
    expect(buildFolioReviewDecorations([suggestion()], doc)).toEqual([
      expect.objectContaining({
        id: "suggestion-1",
        originalText: "30 days",
        range: { from: 12, to: 19 },
        severity: "substantive",
        suggestedText: "45 days",
      }),
    ]);
  });

  test("a review batch decorates all passages together and never a stale subset", () => {
    const document = schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "A1" }, [
        schema.text("Pay within 30 days."),
      ]),
      schema.node("paragraph", { paraId: "B2" }, [
        schema.text("Renew after one year."),
      ]),
    ]);
    const edit = parsePersistedDocxEdit(
      {
        type: REVIEW_REPLACEMENTS,
        operations: [
          {
            id: "op-a",
            blockId: "A1",
            type: "replaceInBlock",
            find: "Pay within 30 days.",
            replace: "Pay within 45 days.",
          },
          {
            id: "op-b",
            blockId: "B2",
            type: "replaceInBlock",
            find: "Renew after one year.",
            replace: "Renew after two years.",
          },
        ],
      },
      "review",
    );
    ok(edit?.pendingOperation === null);
    const item = suggestion({
      ...edit,
      origin: "review",
      snapshot: createFolioAIEditSnapshot(document),
    });
    const ranges = buildFolioReviewDecorations([item], document);
    expect(
      ranges.map(({ originalText, suggestedText, range }) => [
        originalText,
        suggestedText,
        document.textBetween(range.from, range.to),
      ]),
    ).toEqual([
      ["Pay within 30 days.", "Pay within 45 days.", "Pay within 30 days."],
      [
        "Renew after one year.",
        "Renew after two years.",
        "Renew after one year.",
      ],
    ]);
    expect(ranges.at(0)?.id).toBe(item.id);
    expect(new Set(ranges.map(({ id }) => id)).size).toBe(2);
    expect(
      buildFolioReviewDecorations([{ ...item, status: "rejected" }], document),
    ).toEqual([]);
    expect(buildFolioReviewDecorations([{ ...item, snapshot }], doc)).toEqual(
      [],
    );
  });

  test("omits refused, resolved and structurally unrepresentable operations", () => {
    expect(
      buildFolioReviewDecorations(
        [
          suggestion({ status: "accepted" }),
          suggestion({ previewRefused: true }),
          suggestion({
            pendingOperation: {
              blockId: "A1",
              id: "insert-1",
              text: "New paragraph",
              type: "insertAfterBlock",
            },
          }),
        ],
        doc,
      ),
    ).toEqual([]);
  });

  test("reduces a block rewrite to its changed span instead of overflowing the page", () => {
    const longDoc = schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "A1" }, [
        schema.text(
          "The first party is [name], residing at [address], and represented by [representative].",
        ),
      ]),
    ]);
    const longSnapshot = createFolioAIEditSnapshot(longDoc);

    expect(
      buildFolioReviewDecorations(
        [
          suggestion({
            pendingOperation: {
              blockId: "A1",
              id: "suggestion-1",
              text: "The first party is Jan Novak, residing at [address], and represented by [representative].",
              type: "replaceBlock",
            },
            preview: {
              after:
                "The first party is Jan Novak, residing at [address], and represented by [representative].",
              before:
                "The first party is [name], residing at [address], and represented by [representative].",
              type: "replaceBlock",
            },
            snapshot: longSnapshot,
            type: "replaceBlock",
          }),
        ],
        longDoc,
      ),
    ).toEqual([
      expect.objectContaining({
        originalText: "[name]",
        range: { from: 20, to: 26 },
        suggestedText: "Jan Novak",
      }),
    ]);
  });

  test("keeps pure block insertions out of Folio's range-only preview", () => {
    expect(
      buildFolioReviewDecorations(
        [
          suggestion({
            pendingOperation: {
              blockId: "A1",
              id: "suggestion-1",
              text: "Pay promptly within 30 days.",
              type: "replaceBlock",
            },
            preview: {
              after: "Pay promptly within 30 days.",
              before: "Pay within 30 days.",
              type: "replaceBlock",
            },
            type: "replaceBlock",
          }),
        ],
        doc,
      ),
    ).toEqual([]);
  });

  test("keeps whole-paragraph rewrites out of Folio's non-reflowing overlay", () => {
    expect(
      buildFolioReviewDecorations(
        [
          suggestion({
            pendingOperation: {
              blockId: "A1",
              id: "suggestion-1",
              text: "Martina Novotna, residing at Techlovice 113, 503 27 Techlovice, company number 00750883.",
              type: "replaceBlock",
            },
            preview: {
              after:
                "Martina Novotna, residing at Techlovice 113, 503 27 Techlovice, company number 00750883.",
              before: "Pay within 30 days.",
              type: "replaceBlock",
            },
            type: "replaceBlock",
          }),
        ],
        doc,
      ),
    ).toEqual([]);
  });
});

describe("resolveFolioReviewFocusId", () => {
  test("uses the stable operation id after server reconciliation staged a native suggestion", () => {
    const reconciled = suggestion({
      id: "server-suggestion-id",
      pendingOperation: {
        blockId: "A1",
        find: "30 days",
        id: "client-operation-id",
        replace: "45 days",
        type: "replaceInBlock",
      },
      persisted: true,
    });

    expect(
      resolveFolioReviewFocusId({
        focusedId: "server-suggestion-id",
        nativeSuggestionIds: new Set(["client-operation-id"]),
        suggestions: [reconciled],
      }),
    ).toBe("client-operation-id");
  });

  test("keeps the row id when the visible fallback decoration owns it", () => {
    const reconciled = suggestion({
      id: "server-suggestion-id",
      pendingOperation: {
        blockId: "A1",
        find: "30 days",
        id: "client-operation-id",
        replace: "45 days",
        type: "replaceInBlock",
      },
      persisted: true,
    });

    expect(
      resolveFolioReviewFocusId({
        focusedId: "server-suggestion-id",
        nativeSuggestionIds: new Set(),
        suggestions: [reconciled],
      }),
    ).toBe("server-suggestion-id");
  });
});
