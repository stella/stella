import { panic } from "better-result";

import type {
  FolioAIEditOperation,
  FolioAIEditSnapshot,
} from "@stll/folio-react";

import { folioOperationBlockId } from "./review-suggestion-builder";

export const snapshotPreconditionFailed = (
  operation: FolioAIEditOperation,
  anchors: FolioAIEditSnapshot["anchors"],
) =>
  operation.precondition !== undefined &&
  operation.precondition.blockContentHash !==
    anchors[folioOperationBlockId(operation)]?.contentHash;

/**
 * Snapshot blocks as sent to the model: each carries Folio's content
 * hash so the model can echo it as `precondition.blockContentHash` on a
 * `suggest_changes` operation. folio then skips an edit whose block changed
 * between this snapshot and the apply even when its visible text stayed the same.
 */
export const withBlockContentHashes = (snapshot: FolioAIEditSnapshot) =>
  snapshot.blocks.flatMap((block) => {
    const { kind } = block;
    switch (kind) {
      case "diagnostic":
        // Opaque carriers are read-only and cannot be addressed by edit tools.
        return [];
      case "heading":
      case "listItem":
      case "paragraph": {
        const contentHash = snapshot.anchors[block.id]?.contentHash;
        return [
          contentHash === undefined
            ? { ...block, kind }
            : { ...block, kind, blockContentHash: contentHash },
        ];
      }
      default:
        kind satisfies never;
        return panic(`Unhandled snapshot block kind: ${String(kind)}`);
    }
  });
