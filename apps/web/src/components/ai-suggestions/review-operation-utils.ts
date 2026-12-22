import { panic } from "better-result";

import type { FolioAIParagraphBlock } from "@stll/folio-core";
import { createFolioAITextRangeHandle } from "@stll/folio-core/ai-edits";
import type { FolioAIEditSkipReason } from "@stll/folio-core/ai-edits";
import type {
  FolioAIEditOperation,
  FolioAIEditSnapshot,
} from "@stll/folio-react";

import { folioOperationBlockId } from "./review-suggestion-builder";
import { snapshotPreconditionFailed } from "./snapshot-blocks";

export type ReviewOperationSnapshotBlock = Pick<
  FolioAIParagraphBlock,
  "id" | "text" | "styleId"
>;

export const reviewOperationSkipReason = (
  operation: FolioAIEditOperation,
  blocksById: ReadonlyMap<string, ReviewOperationSnapshotBlock>,
  anchors: FolioAIEditSnapshot["anchors"],
): FolioAIEditSkipReason | null => {
  const blockId = folioOperationBlockId(operation);
  const block = blocksById.get(blockId);
  if (!block) {
    return "missingBlock";
  }
  if (snapshotPreconditionFailed(operation, anchors)) {
    return "preconditionFailed";
  }
  if ("range" in operation) {
    const { startOffset, endOffset, selectedTextHash } = operation.range;
    const selection = createFolioAITextRangeHandle({
      blockId,
      text: block.text,
      startOffset,
      endOffset,
    });
    if (selection?.selectedTextHash !== selectedTextHash) {
      return "staleRange";
    }
  }
  switch (operation.type) {
    case "replaceInBlock":
    case "commentOnBlock": {
      if (
        operation.type === "replaceInBlock" &&
        operation.find === operation.replace
      ) {
        return "noopOperation";
      }
      const needle =
        operation.type === "replaceInBlock" ? operation.find : operation.quote;
      if (needle === undefined) {
        return null;
      }
      // Folio has normalized no-break spaces already. Accept requires one
      // literal match, counting overlaps, so let the model retry now.
      const start = block.text.indexOf(needle);
      if (start === -1) {
        return "missingFind";
      }
      return block.text.includes(needle, start + 1) ? "ambiguousFind" : null;
    }
    case "replaceBlock": {
      const requestedStyleChanged =
        operation.styleId !== undefined && operation.styleId !== block.styleId;
      return operation.text === block.text && !requestedStyleChanged
        ? "noopOperation"
        : null;
    }
    case "replaceRange": {
      const selected = block.text.slice(
        operation.range.startOffset,
        operation.range.endOffset,
      );
      return selected === operation.replace ? "noopOperation" : null;
    }
    // Never a no-op against a text snapshot. A structural edit changes the
    // document's shape rather than a block's words, and `formatRange` /
    // `setBlockParagraphProperties` change formatting the snapshot does not
    // carry: it holds each block's text and style id, not its inline runs or
    // list level, so a comparison here could only ever be half of one.
    case "commentOnRange":
    case "deleteBlock":
    case "splitBlock":
    case "mergeBlockWithNext":
    case "formatRange":
    case "setBlockParagraphProperties":
    case "insertAfterBlock":
    case "insertBeforeBlock":
    case "insertSignatureTable":
    case "insertTable":
    case "deleteTable":
    case "insertTableRow":
    case "deleteTableRow":
    case "insertTableColumn":
    case "deleteTableColumn":
    case "mergeTableCells":
    case "splitTableCell":
    case "deleteNote":
      return null;
    default:
      operation satisfies never;
      return panic(`Unhandled operation: ${String(operation)}`);
  }
};
