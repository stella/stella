import type { FolioAgentBridge } from "@stll/folio-agents";
import {
  getFolioDocumentOperationIssues,
  getFolioDocumentOperationReceipts,
} from "@stll/folio-core";
import type {
  FolioDocumentOperationBatch,
  FolioDocumentOperationResult,
} from "@stll/folio-core";

type ReviewPlacement = Pick<
  Extract<FolioDocumentOperationResult, { status: "queued" }>,
  "queued" | "skipped"
>;

// Both review surfaces can check block anchors, but neither owns a version
// token. A parked operation has no committed paragraphs or undo handle yet.
export const reviewQueueBridge =
  (
    place: (batch: FolioDocumentOperationBatch) => ReviewPlacement | null,
  ): FolioAgentBridge["applyDocumentOperations"] =>
  ({ read, batch }) => {
    const placement = read === "blocks" ? place(batch) : null;
    if (!placement) {
      const skipped: FolioDocumentOperationResult["skipped"] =
        batch.operations.map(({ id }) => ({
          id,
          reason:
            read === "document"
              ? "documentVersionMismatch"
              : "documentNotEditable",
        }));
      return {
        version: batch.version,
        status: "rejected",
        applied: [],
        skipped,
        paragraphs: [],
        issues: getFolioDocumentOperationIssues(batch.operations, skipped),
        receipts: [],
        undoHandle: null,
      };
    }
    const { queued, skipped } = placement;
    return {
      version: batch.version,
      status: "queued",
      applied: [],
      queued,
      skipped,
      paragraphs: [],
      issues: getFolioDocumentOperationIssues(batch.operations, skipped),
      receipts: getFolioDocumentOperationReceipts(batch.operations, queued),
      undoHandle: null,
    };
  };
