import { describe, expect, test } from "bun:test";

import { createFolioAIEditSnapshot } from "@stll/folio-core/ai-edits";
import { schema } from "@stll/folio-core/prosemirror";
import type { DocxEditorRef, FolioAIEditOperation } from "@stll/folio-react";

import { parsePersistedDocxEdit } from "@/components/docx/operation-payload";

import {
  applyReviewChange,
  skipEveryMember,
  undoAcceptedMembers,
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

test("a persisted text-only anchor stays reviewable but cannot reach the editor", () => {
  const operation = {
    type: "replaceInBlock",
    id: "proposal",
    blockId: "A1",
    find: "30 days",
    replace: "45 days",
  };
  const edit = parsePersistedDocxEdit(
    {
      ...operation,
      precondition: { blockTextHash: "h1a2b3" },
    },
    "chat",
  );
  if (!edit || !("unverified" in edit)) {
    expect.unreachable("Expected an unverified preview");
  }
  expect(edit.unverified.preview).toMatchObject({
    before: operation.find,
    after: operation.replace,
  });
  expect(edit.pendingOperation).toBeNull();
  const { editor, batches } = fakeEditor(() => true);
  const member = {
    ...deletion(operation.id, operation.blockId),
    ...edit,
    preview: edit.unverified.preview,
    type: operation.type,
  };
  const outcomes = applyReviewChange({
    editor,
    members: [member],
    isStanding: false,
    mode: "direct",
    author: "Reviewer",
  });
  expect(batches).toHaveLength(0);
  expect(outcomes).toEqual(
    skipEveryMember([member], "direct", "documentNotEditable"),
  );
});

describe("accepting a deletion run", () => {
  const heading = deletion("heading", "b13");
  const body = deletion("body", "b13-1");
  const bodyAgain = deletion("body-again", "b13-1");

  test("applies every distinct operation in one batch", () => {
    const { editor, batches } = fakeEditor(() => true);

    const outcomes = applyReviewChange({
      editor,
      members: [heading, body, bodyAgain],
      isStanding: false,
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
      isStanding: false,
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

describe("one finding affecting several clauses", () => {
  const payment = {
    id: "payment",
    type: "replaceInBlock",
    blockId: "A1",
    find: "1. Pay in 30 days.",
    replace: "1. Pay in 45 days.",
  } as const;
  const notice = {
    id: "notice",
    type: "replaceInBlock",
    blockId: "B2",
    find: "2. Give notice by mail.",
    replace: "2. Give notice by email.",
  } as const;
  const current = createFolioAIEditSnapshot(
    schema.node("doc", undefined, [
      schema.node("paragraph", { paraId: payment.blockId }, [
        schema.text(` ${payment.find}`),
      ]),
      schema.node("paragraph", { paraId: "C3" }, [
        schema.text("Separate agreement."),
      ]),
      schema.node("paragraph", { paraId: notice.blockId }, [
        schema.text(notice.find),
      ]),
    ]),
  );
  const finding = {
    ...deletion("finding", payment.blockId),
    origin: "review",
    pendingOperation: null,
    type: payment.type,
    summary: "Update payment and notice",
    preview: {
      type: payment.type,
      before: payment.find,
      after: payment.replace,
      contextBefore: "",
      contextAfter: "",
    },
    reviewBatch: [payment, notice],
    snapshot: current,
  } as const satisfies ReviewSuggestion;

  test("submits only the targeted paragraphs together and reverts every tracked mark", () => {
    const { editor, batches } = fakeEditor(() => true);
    editor.createAIEditSnapshot = () => current;
    const rejected: number[][] = [];
    editor.rejectAIEditOperation = (ids) => {
      rejected.push(typeof ids === "number" ? [ids] : [...ids]);
      return true;
    };
    const [{ outcome }] = applyReviewChange({
      editor,
      members: [finding],
      isStanding: false,
      mode: "tracked-changes",
      author: "",
    });
    expect(batches).toHaveLength(1);
    expect(batches.at(0)?.batch).toMatchObject({
      atomic: true,
      mode: "tracked-changes",
      operations: [payment, notice],
    });
    expect(outcome).toMatchObject({
      status: "accepted",
      revisionIds: [1, 2, 3, 4],
    });
    expect(undoAcceptedMembers(editor, [outcome])).toBe(true);
    expect(rejected).toEqual([[1, 2, 3, 4]]);
  });

  test("a direct edit reverts with one handle for both clauses", () => {
    const { editor, undone } = fakeEditor(() => true);
    editor.createAIEditSnapshot = () => current;
    editor.applyDocumentOperations = ({ batch }) => ({
      applied: batch.operations.map(({ id }) => ({ id })),
      skipped: [],
      undoHandle: UNDO,
    });
    const [{ outcome }] = applyReviewChange({
      editor,
      members: [finding],
      isStanding: false,
      mode: "direct",
      author: "",
    });
    expect(outcome).toMatchObject({
      status: "accepted",
      revisionIds: null,
      appliedMode: "direct",
    });
    expect(undoAcceptedMembers(editor, [outcome])).toBe(true);
    expect(undone).toEqual([UNDO]);
  });

  test("a changed or missing paragraph blocks every write even when the old text still occurs", () => {
    const { editor, batches } = fakeEditor(() => true);
    for (const blocks of [
      current.blocks.filter(({ id }) => id !== notice.blockId),
      current.blocks.map((block) =>
        block.id === notice.blockId
          ? { ...block, text: `${notice.find} Except in March.` }
          : block,
      ),
    ]) {
      editor.createAIEditSnapshot = () => ({ ...current, blocks });
      const [{ outcome }] = applyReviewChange({
        editor,
        members: [finding],
        isStanding: false,
        mode: "tracked-changes",
        author: "",
      });
      expect(outcome.status).toBe("skipped");
    }
    expect(batches).toEqual([]);
  });

  test("duplicate ids and repeated targets cannot collapse into one edit", () => {
    const { editor, batches } = fakeEditor(() => true);
    editor.createAIEditSnapshot = () => current;
    for (const second of [
      { ...notice, id: payment.id },
      { ...payment, id: notice.id },
    ]) {
      const [{ outcome }] = applyReviewChange({
        editor,
        members: [{ ...finding, reviewBatch: [payment, second] }],
        isStanding: false,
        mode: "direct",
        author: "",
      });
      expect(outcome.status).toBe("skipped");
    }
    expect(batches).toEqual([]);
  });

  test("rolls a partial result back before returning one refusal", () => {
    const { editor, undone } = fakeEditor(({ id }) => id === payment.id);
    editor.createAIEditSnapshot = () => current;
    const outcomes = applyReviewChange({
      editor,
      members: [finding],
      isStanding: false,
      mode: "tracked-changes",
      author: "",
    });
    expect(undone).toEqual([UNDO]);
    expect(outcomes.map(({ outcome }) => outcome.status)).toEqual(["skipped"]);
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
        return { type: "answered", refused: [] };
      },
    });
    expect(rejected).toEqual([]);
    create.resolve(undefined);
    await tracked;
    expect(await resolution).toEqual(["outdated"]);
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
      ["removedContent", "not-applied"],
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
          return { type: "failed" };
        },
      });
      expect(status).toEqual([expected]);
      expect(useReviewStore.getState().sessions[entityId]?.at(0)?.status).toBe(
        "pending",
      );
    }
    expect(rejected).toEqual(["row", "row", "row", "row"]);
    store.resetSession(entityId);
  });

  test("a skipped row the server refuses to reject takes the place it has there", async () => {
    const entityId = "skipped-elsewhere";
    const store = useReviewStore.getState();
    const rows = ["gone", "colleague", "own", "decided"].map((id) => ({
      ...deletion(id, id),
      persisted: true,
    }));
    store.appendSuggestions(entityId, rows);
    const feedback = await settleSkippedApplies({
      entityId,
      skipped: rows.map((row) =>
        skipEveryMember([row], "direct", "changedBlock"),
      ),
      earlierWrites: Promise.resolve(),
      rejectPending: async () => ({
        type: "answered",
        refused: [
          { id: "colleague", reason: "applied_by_other" },
          { id: "own", reason: "held_in_draft" },
          { id: "decided", reason: "decided" },
        ],
      }),
    });
    expect(feedback).toEqual([
      "outdated",
      "applied_by_other",
      "held_in_draft",
      "decided",
    ]);
    expect(
      useReviewStore
        .getState()
        .sessions[entityId]?.map(({ id, status }) => [id, status]),
    ).toEqual([
      ["colleague", "accepted-by-other"],
      ["own", "accepted"],
    ]);
    store.resetSession(entityId);
  });
});
