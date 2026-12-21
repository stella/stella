import { expect, test } from "bun:test";

import { DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE } from "@stll/api-contract/chat-docx-suggestions";
import {
  executeFolioToolCall,
  FOLIO_AGENT_TOOL_NAMES,
} from "@stll/folio-agents";
import { createFolioAIEditSnapshot } from "@stll/folio-core/ai-edits";
import { schema } from "@stll/folio-core/prosemirror";

import { reviewQueueBridge } from "./review-queue-bridge";

test("Folio hands each review surface a checked block without reporting a committed edit", () => {
  const snapshot = createFolioAIEditSnapshot(
    schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: "A1" }, [schema.text("Before")]),
    ]),
  );
  const blockContentHash = snapshot.anchors["A1"]?.contentHash;
  if (!blockContentHash) {
    expect.unreachable("Missing source paragraph");
  }
  for (const suggestChanges of Object.values(
    DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE,
  )) {
    const placed: string[] = [];
    const result = executeFolioToolCall(
      FOLIO_AGENT_TOOL_NAMES.suggestChanges,
      {
        operations: [
          {
            type: "replaceBlock",
            blockId: "A1",
            text: "After",
            precondition: { blockContentHash },
            severity: "low",
            area: "Terms",
          },
        ],
      },
      {
        snapshot: () => snapshot,
        applyDocumentOperations: reviewQueueBridge(({ operations }) => {
          const queued = operations.map(({ id }) => ({ id }));
          placed.push(...queued.map(({ id }) => id));
          return { queued, skipped: [] };
        }),
        getChanges: () => [],
        getComments: () => [],
        replyToComment: () => false,
        resolveComment: () => false,
      },
      { suggestChanges },
    );
    expect(placed).toHaveLength(1);
    expect(result).toMatchObject({
      ok: true,
      result: {
        applied: [],
        skipped: [],
        paragraphs: [],
        queued: [{ id: placed.at(0) }],
      },
    });
  }
});

test("a review surface cannot park a batch whose document version it cannot verify", () => {
  const queue = reviewQueueBridge(() =>
    expect.unreachable("Unexpected placement"),
  );
  const result = queue({
    read: "document",
    version: "v1",
    batch: {
      version: 1,
      mode: "direct",
      operations: [{ id: "delete", type: "deleteBlock", blockId: "A1" }],
    },
  });
  expect(result).toMatchObject({
    status: "rejected",
    applied: [],
    skipped: [{ id: "delete", reason: "documentVersionMismatch" }],
    paragraphs: [],
    receipts: [],
  });
});
