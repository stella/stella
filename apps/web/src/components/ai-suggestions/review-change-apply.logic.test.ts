import { describe, expect, test } from "bun:test";

import type { DocxEditorRef, FolioAIEditOperation } from "@stll/folio-react";

import {
  applyReviewChange,
  skipEveryMember,
} from "./review-change-apply.logic";
import type { ReviewChangeApplyEditor } from "./review-change-apply.logic";
import { settleSkippedApplies } from "./review-change-resolution.logic";
import {
  earlierReviewSessionWrites,
  trackReviewSessionWrite,
} from "./review-session-writes";
import { useReviewStore } from "./review-store";
import type { ReviewSuggestion } from "./review-store";

const snapshot = { anchors: {}, blocks: [] };
const UNDO = { id: "undo", type: "documentOperationUndo" } as const;

const deletion = (id: string, blockId: string): ReviewSuggestion => ({
  applyMode: null,
  area: "Profiling",
  blockId,
  id,
  origin: "chat",
  pendingOperation: { id: `op-${id}`, type: "deleteBlock", blockId },
  preview: { type: "deleteBlock", before: id },
  revisionIds: null,
  severity: "medium",
  snapshot,
  status: "applying",
  summary: `Delete ${id}`,
  type: "deleteBlock",
  proposalBatchId: "proposal-1",
  undoHandle: null,
});

type ApplyOptions = Parameters<DocxEditorRef["applyDocumentOperations"]>[0];

/** An editor that applies the operations `lands` names and skips the rest. */
const fakeEditor = (lands: (operation: FolioAIEditOperation) => boolean) => {
  const batches: ApplyOptions[] = [];
  const undone: unknown[] = [];
  const editor: ReviewChangeApplyEditor = {
    applyDocumentOperations: (options) => {
      batches.push(options);
      const landed = options.batch.operations.filter(lands);
      return {
        applied: landed.map((operation, index) => ({
          id: operation.id,
          revisionIds: [index * 2 + 1, index * 2 + 2],
        })),
        skipped: options.batch.operations
          .filter((operation) => !lands(operation))
          .map((operation) => ({
            id: operation.id,
            reason: "changedBlock" as const,
          })),
        undoHandle: landed.length === 0 ? null : UNDO,
      };
    },
    createAIEditSnapshot: () => null,
    rejectAIEditOperation: () => true,
    undoDocumentOperations: (undoHandle) => {
      undone.push(undoHandle);
      return { status: "undone", undoHandle };
    },
  };
  return { editor, batches, undone };
};

describe("accepting a deletion run", () => {
  const heading = deletion("heading", "b13");
  const body = deletion("body", "b13-1");
  const bodyAgain = deletion("body-again", "b13-1");

  test("applies every distinct operation in one batch", () => {
    const { editor, batches } = fakeEditor(() => true);

    const outcomes = applyReviewChange({
      editor,
      members: [heading, body, bodyAgain],
      mode: "tracked-changes",
      author: "Jana Nováková",
    });

    expect(batches).toHaveLength(1);
    expect(batches.at(0)?.batch.atomic).toBe(true);
    expect(
      batches.at(0)?.batch.operations.map((operation) => operation.id),
    ).toEqual(["op-heading", "op-body"]);
    expect(
      outcomes.map(({ member, outcome }) => [
        member.id,
        outcome.status,
        outcome.revisionIds,
        outcome.undoHandle,
      ]),
    ).toEqual([
      ["heading", "accepted", [1, 2], UNDO],
      ["body", "accepted", [3, 4], UNDO],
      ["body-again", "accepted", [3, 4], UNDO],
    ]);
  });

  test("accepts nothing when the batch lands only part of the run", () => {
    const { editor, undone } = fakeEditor(
      (operation) => operation.id === "op-heading",
    );

    const outcomes = applyReviewChange({
      editor,
      members: [heading, body],
      mode: "tracked-changes",
      author: "",
    });

    expect(undone).toEqual([UNDO]);
    expect(
      outcomes.map(({ outcome }) => [
        outcome.status,
        outcome.skipReason,
        outcome.revisionIds,
        outcome.undoHandle,
      ]),
    ).toEqual([
      ["skipped", "atomicBatchRejected", null, null],
      ["skipped", "changedBlock", null, null],
    ]);
  });
});

describe("retiring outdated proposals", () => {
  test("a mixed batch waits for create and only retires stale rows under their server ids", async () => {
    const entityId = "review-creation";
    const store = useReviewStore.getState();
    const peer = deletion("peer", "b1");
    const outdated = deletion("stale", "b2");
    const client = { ...outdated, id: "op-stale" };
    const finding = {
      ...deletion("finding", "b4"),
      origin: "review",
      persisted: true,
    } as const;
    const manual = { ...deletion("manual", "b3"), status: "rejected" } as const;
    store.appendSuggestions(entityId, [peer, client, manual, finding]);
    store.setFocusedId(entityId, client.id);
    const create = Promise.withResolvers<undefined>();
    const tracked = trackReviewSessionWrite(
      entityId,
      create.promise.then(() =>
        store.reconcileServerIds(entityId, {
          refToId: { [client.id]: "server", [peer.id]: "other" },
          createdAt: new Date(0),
        }),
      ),
    );
    const rejected: string[] = [];
    const resolution = settleSkippedApplies({
      entityId,
      skipped: [
        skipEveryMember([finding], "direct", "changedBlock"),
        skipEveryMember([peer, client], "tracked-changes", (member) =>
          member === client ? "preconditionFailed" : "atomicBatchRejected",
        ),
      ],
      earlierWrites: earlierReviewSessionWrites(entityId),
      rejectPending: async (ids) => {
        rejected.push(...ids);
        return "synced";
      },
    });
    expect(rejected).toEqual([]);
    create.resolve(undefined);
    await tracked;
    expect(await resolution).toBe("outdated");
    expect(rejected).toEqual(["server"]);
    expect(useReviewStore.getState().focusedId[entityId]).toBeNull();
    expect(
      useReviewStore
        .getState()
        .sessions[entityId]?.map(({ id, status }) => [id, status]),
    ).toEqual([
      ["other", "pending"],
      ["manual", "rejected"],
      ["finding", "pending"],
    ]);
    store.resetSession(entityId);
  });

  test("a refused write restores the card and retryable skips never send a rejection", async () => {
    const entityId = "review-failure";
    const store = useReviewStore.getState();
    const row = { ...deletion("row", "b1"), persisted: true };
    store.appendSuggestions(entityId, [row]);
    const rejected: string[] = [];
    for (const [reason, expected] of [
      ["missingBlock", "failed"],
      ["changedBlock", "failed"],
      ["missingFind", "failed"],
      ["staleRange", "failed"],
      ["overlappingOperation", "not-applied"],
      ["documentNotEditable", "not-applied"],
      ["pendingDeletion", "not-applied"],
      ["existingRevisionConflict", "not-applied"],
      ["unsupportedMode", "not-applied"],
      ["atomicBatchRejected", "not-applied"],
      ["documentVersionMismatch", "not-applied"],
    ] as const) {
      store.setStatusBatch(entityId, [row.id], "applying");
      const status = await settleSkippedApplies({
        entityId,
        skipped: [skipEveryMember([row], "direct", reason)],
        earlierWrites: earlierReviewSessionWrites(entityId),
        rejectPending: async (ids) => {
          rejected.push(...ids);
          return "failed";
        },
      });
      expect(status).toBe(expected);
      expect(useReviewStore.getState().sessions[entityId]?.at(0)?.status).toBe(
        "pending",
      );
    }
    expect(rejected).toEqual(["row", "row", "row", "row"]);
    store.resetSession(entityId);
  });
});
