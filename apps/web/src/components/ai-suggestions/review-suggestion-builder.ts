/**
 * Shared builders for AI DOCX review suggestions.
 *
 * These pure helpers turn a folio edit operation plus the block
 * snapshot the AI saw into the panel-facing shape: a human summary,
 * the anchoring block id, the reviewer comment, and the inline
 * redline preview. They are extracted here (rather than living in
 * the chat overlay) so hydration — rebuilding persisted suggestions
 * from their stored `opPayload` on reload — reuses the exact same
 * derivation the live queue path uses. Keep them free of React and
 * of chat/tool-input shapes.
 */

import { panic } from "better-result";

import type { FolioAIParagraphBlock } from "@stll/folio-core";
import type { FolioAIEditOperation } from "@stll/folio-react";

import { describeOperationSummary } from "@/components/ai-suggestions/review-operation-labels";
import type { ReviewSuggestionPreview } from "@/components/ai-suggestions/review-store";
import { getTranslator } from "@/i18n/i18n-store";

/**
 * A single block as the AI saw it at proposal time. Structurally a
 * subset of `FolioAIEditSnapshot["blocks"][number]`, so a snapshot's
 * blocks can be fed straight in.
 */
export type SnapshotBlock = Pick<
  FolioAIParagraphBlock,
  "id" | "text" | "displayLabel" | "styleId" | "previewRuns"
>;

const PREVIEW_CONTEXT_CHARS = 60;
const PREVIEW_ANCHOR_CHARS = 80;

/**
 * The stored one-line summary of an operation, in the reader's language.
 *
 * Translated at queue / hydration time because it is a stored field: the card,
 * its accessible label and the screen-reader summary all read it back. A
 * language switch therefore leaves an already-queued summary in the old
 * language until the session is re-hydrated from the server, which is the
 * cheap side of the trade against threading a translator through every
 * producer.
 *
 * `blockLabel` is the clause number from the snapshot the AI saw. Block ids
 * never appear: see `review-operation-labels`.
 */
export const summarizeOperation = (
  operation: FolioAIEditOperation,
  blockLabel?: string,
): string => {
  const { key, values } = describeOperationSummary(operation, blockLabel);
  return getTranslator()(key, values);
};

/** The block a folio operation anchors to; range ops carry it on the handle. */
export const folioOperationBlockId = (
  operation: FolioAIEditOperation,
): string =>
  operation.type === "replaceRange" ||
  operation.type === "commentOnRange" ||
  operation.type === "formatRange"
    ? operation.range.blockId
    : operation.blockId;

// `in` narrowing instead of excluding comment-less variants by
// discriminator: the 0.12 operation union grew table ops without
// `comment`, and enumerating every comment-less type is brittle.
export const folioOperationComment = (operation: FolioAIEditOperation) =>
  "comment" in operation ? operation.comment : undefined;

/**
 * What the operation itself says it changes, without any text read from the
 * document as it is now: that one may hold the change already, or have moved on.
 */
export const previewFromOperation = (
  operation: FolioAIEditOperation,
): ReviewSuggestionPreview => {
  const text = "text" in operation ? operation.text : "";
  return {
    type: "unverified",
    before: operation.type === "replaceInBlock" ? operation.find : "",
    after: "replace" in operation ? operation.replace : text,
  };
};

/**
 * Build a redline preview for one operation against the snapshot
 * the AI saw. Returns `null` when the operation references a block
 * we don't have: every op here is block-anchored, so a preview built
 * from an empty block would be misleading and would fail on apply. A
 * missing block happens when the editor snapshot isn't ready yet, or
 * when a stored suggestion outlived the block it targeted; the caller
 * treats a null return as "skip / missingBlock". `formatRange` returns
 * null regardless (it is outside this tool's accepted subset).
 */
export const buildPreview = (
  operation: FolioAIEditOperation,
  blocksById: Map<string, SnapshotBlock>,
): ReviewSuggestionPreview | null => {
  // `formatRange` never renders here; skip it before the block lookup so an
  // out-of-subset op can't be gated on block presence.
  if (operation.type === "formatRange") {
    return null;
  }

  const block = blocksById.get(folioOperationBlockId(operation));
  if (block === undefined) {
    return null;
  }
  const blockText = block.text.toWellFormed();
  switch (operation.type) {
    // Range-addressed edits render with the replaceInBlock preview: the
    // handle's offsets locate the replaced text inside the snapshot block
    // the same way a `find` match does.
    case "replaceRange": {
      const start = operation.range.startOffset;
      const end = Math.min(operation.range.endOffset, blockText.length);
      if (start >= end) {
        return null;
      }
      const contextStart = Math.max(0, start - PREVIEW_CONTEXT_CHARS);
      const contextEnd = Math.min(
        blockText.length,
        end + PREVIEW_CONTEXT_CHARS,
      );
      return {
        type: "replaceInBlock",
        contextBefore: blockText.slice(contextStart, start),
        before: blockText.slice(start, end),
        after: operation.replace,
        contextAfter: blockText.slice(end, contextEnd),
        ...(block.previewRuns !== undefined && {
          sourceRuns: block.previewRuns,
          contextStart,
          matchStart: start,
          matchEnd: end,
          contextEnd,
        }),
      };
    }
    // Anchored like commentOnBlock with a quote: the sliced range text is
    // the anchor, so no anchorRuns (those render from the block start).
    case "commentOnRange": {
      const start = operation.range.startOffset;
      const end = Math.min(operation.range.endOffset, blockText.length);
      const anchor =
        start < end
          ? blockText.slice(start, end)
          : blockText.slice(0, PREVIEW_ANCHOR_CHARS);
      return { type: "commentOnBlock", anchor };
    }
    case "replaceInBlock": {
      const find = operation.find.toWellFormed();
      const idx = blockText.indexOf(find);
      if (idx === -1) {
        return {
          type: "replaceInBlock",
          contextBefore: blockText.slice(0, PREVIEW_CONTEXT_CHARS),
          before: find,
          after: operation.replace,
          contextAfter: "",
          ...(block.previewRuns !== undefined && {
            sourceRuns: block.previewRuns,
          }),
        };
      }
      const contextStart = Math.max(0, idx - PREVIEW_CONTEXT_CHARS);
      const matchEnd = idx + find.length;
      const contextEnd = Math.min(
        blockText.length,
        matchEnd + PREVIEW_CONTEXT_CHARS,
      );
      return {
        type: "replaceInBlock",
        contextBefore: blockText.slice(contextStart, idx),
        before: find,
        after: operation.replace,
        contextAfter: blockText.slice(matchEnd, contextEnd),
        ...(block.previewRuns !== undefined && {
          sourceRuns: block.previewRuns,
          contextStart,
          matchStart: idx,
          matchEnd,
          contextEnd,
        }),
      };
    }
    case "replaceBlock":
      return {
        type: "replaceBlock",
        before: blockText,
        after: operation.text,
        ...(block.previewRuns !== undefined && {
          sourceRuns: block.previewRuns,
        }),
      };
    case "deleteBlock":
      return {
        type: "deleteBlock",
        before: blockText,
        ...(block.previewRuns !== undefined && {
          sourceRuns: block.previewRuns,
        }),
      };
    case "insertBeforeBlock":
    case "insertAfterBlock":
      return {
        type: operation.type,
        anchor: blockText.slice(0, PREVIEW_ANCHOR_CHARS),
        after: operation.text,
        ...(block.previewRuns !== undefined && {
          anchorRuns: block.previewRuns,
          anchorEnd: Math.min(blockText.length, PREVIEW_ANCHOR_CHARS),
        }),
      };
    case "commentOnBlock":
      return {
        type: "commentOnBlock",
        anchor: operation.quote ?? blockText.slice(0, PREVIEW_ANCHOR_CHARS),
        ...(operation.quote === undefined &&
          block.previewRuns !== undefined && {
            anchorRuns: block.previewRuns,
            anchorEnd: Math.min(blockText.length, PREVIEW_ANCHOR_CHARS),
          }),
      };
    case "insertSignatureTable":
      return {
        type: "insertSignatureTable",
        anchor: blockText.slice(0, PREVIEW_ANCHOR_CHARS),
        parties: operation.parties,
        position: operation.position ?? "after",
        ...(block.previewRuns !== undefined && {
          anchorRuns: block.previewRuns,
          anchorEnd: Math.min(blockText.length, PREVIEW_ANCHOR_CHARS),
        }),
      };
    // Folio applies structural and table ops natively; stella only anchors
    // and labels them, so there is no find/replace text diff to render. Show
    // a neutral anchor excerpt of the targeted block (same shape as an
    // unquoted commentOnBlock preview). The card's summary line carries
    // the specific action ("Insert table row", "Split paragraph 2.1", ...).
    case "splitBlock":
    case "mergeBlockWithNext":
    case "setBlockParagraphProperties":
    case "insertTable":
    case "deleteTable":
    case "insertTableRow":
    case "deleteTableRow":
    case "insertTableColumn":
    case "deleteTableColumn":
    case "mergeTableCells":
    case "splitTableCell":
    case "deleteNote":
      return {
        type: "commentOnBlock",
        anchor: blockText.slice(0, PREVIEW_ANCHOR_CHARS),
        ...(block.previewRuns !== undefined && {
          anchorRuns: block.previewRuns,
          anchorEnd: Math.min(blockText.length, PREVIEW_ANCHOR_CHARS),
        }),
      };
    default:
      operation satisfies never;
      return panic(`Unhandled operation: ${String(operation)}`);
  }
};
