import { afterEach, describe, expect, test } from "bun:test";

import {
  closeDocxDraft,
  openDocxDraft,
  readDraftSuggestions,
} from "@/components/docx/docx-draft-suggestions";
import type { DraftApply } from "@/components/docx/docx-draft-suggestions";

import type {
  DocxResolveResult,
  DocxSuggestionRefusal,
} from "./docx-suggestion-persistence";
import type { ReviewChangeUndoEditor } from "./review-change-apply.logic";
import {
  replayResolvedSuggestions,
  settleRefusedSuggestions,
} from "./review-change-resolution.logic";
import type { ReplayRow } from "./review-change-resolution.logic";
import { useReviewStore } from "./review-store";
import type { ReviewSuggestion, ReviewSuggestionStatus } from "./review-store";

const ACCEPT_BATCH = { id: "undo-1", type: "documentOperationUndo" } as const;
const OTHER_ACCEPT_BATCH = {
  id: "undo-2",
  type: "documentOperationUndo",
} as const;

const acceptedDeletion = (
  id: string,
  undoHandle: ReviewSuggestion["undoHandle"],
): ReplayRow => ({
  applyMode: "direct",
  area: "Profiling",
  blockId: `block-${id}`,
  id,
  origin: "chat",
  pendingOperation: { id: `op-${id}`, type: "deleteBlock", blockId: id },
  persisted: true,
  preview: { type: "deleteBlock", before: id },
  proposalBatchId: "proposal-1",
  revisionIds: null,
  severity: "medium",
  snapshot: null,
  status: "accepted",
  summary: `Delete ${id}`,
  type: "deleteBlock",
  undoHandle,
});

type ReplayHarnessOptions = {
  rows: readonly ReplayRow[];
  resolveResults: Record<string, DocxResolveResult>;
};

const replayHarness = ({ rows, resolveResults }: ReplayHarnessOptions) => {
  const session = new Map<string, ReviewSuggestion>();
  const undone: unknown[] = [];
  const reverted: string[] = [];
  const editor: ReviewChangeUndoEditor = {
    rejectAIEditOperation: () => true,
    undoDocumentOperations: (undoHandle) => {
      undone.push(undoHandle);
      return { status: "undone", undoHandle };
    },
  };
  for (const row of rows) {
    session.set(row.id, {
      ...row,
      readAppliedEditor: row.readAppliedEditor ?? (() => editor),
    });
  }
  const replay = async () =>
    await replayResolvedSuggestions({
      rows,
      resolve: async (row) =>
        await Promise.resolve(resolveResults[row.id] ?? "synced"),
      revert: async (row) => {
        reverted.push(row.id);
        return await Promise.resolve("synced" as const);
      },
      run: async (_row, write) => await write(),
      readLive: (id) => session.get(id),
      updateSuggestion: (id, patch) => {
        const row = session.get(id);
        if (row !== undefined) {
          session.set(id, { ...row, ...patch });
        }
      },
    });
  const statusOf = (id: string) => session.get(id)?.status;
  return { replay, undone, reverted, statusOf };
};

describe("replaying resolutions made before the rows were persisted", () => {
  test("a failed member takes its whole accept batch back", async () => {
    const harness = replayHarness({
      rows: [
        acceptedDeletion("heading", ACCEPT_BATCH),
        acceptedDeletion("body", ACCEPT_BATCH),
      ],
      resolveResults: { body: "failed" },
    });

    const results = await harness.replay();

    expect(results).toContain("failed");
    expect(harness.undone).toEqual([ACCEPT_BATCH]);
    expect(harness.statusOf("heading")).toBe("pending");
    expect(harness.statusOf("body")).toBe("pending");
    expect(harness.reverted).toEqual(["heading"]);
  });

  test("server compensation survives replacement of the applying view", async () => {
    const harness = replayHarness({
      rows: ["heading", "body"].map((id) => ({
        ...acceptedDeletion(id, ACCEPT_BATCH),
        readAppliedEditor: () => null,
      })),
      resolveResults: { body: "failed" },
    });

    await harness.replay();
    expect(harness.undone).toEqual([]);
    expect(harness.reverted).toEqual(["heading"]);
    expect(harness.statusOf("heading")).toBe("pending");
    expect(harness.statusOf("body")).toBe("pending");
  });

  test("a batch whose text has to stay waits for the draft's next save", async () => {
    const sessionId = "edit-session";
    const entityId = "replayed-document";
    openDocxDraft({ sessionId, entityId, held: [] });
    const draftApply: DraftApply = { sessionId, takenOut: null };
    const harness = replayHarness({
      rows: ["heading", "body"].map((id) => ({
        ...acceptedDeletion(id, ACCEPT_BATCH),
        draftApply,
        readAppliedEditor: () => ({
          rejectAIEditOperation: () => false,
          undoDocumentOperations: (undoHandle) => ({
            status: "rejected",
            reason: "notLatest",
            undoHandle,
          }),
        }),
      })),
      resolveResults: { body: "failed" },
    });

    expect(await harness.replay()).not.toContain("failed");

    expect(harness.reverted).toEqual([]);
    expect(harness.statusOf("heading")).toBe("accepted");
    expect(harness.statusOf("body")).toBe("accepted");
    expect(readDraftSuggestions(sessionId)).toEqual([
      { id: "heading", appliedMode: "direct" },
      { id: "body", appliedMode: "direct" },
    ]);
    closeDocxDraft(sessionId, "no_changes");
  });

  test("a separate accept batch keeps its resolution", async () => {
    const harness = replayHarness({
      rows: [
        acceptedDeletion("heading", ACCEPT_BATCH),
        acceptedDeletion("body", ACCEPT_BATCH),
        acceptedDeletion("later", OTHER_ACCEPT_BATCH),
      ],
      resolveResults: { body: "failed" },
    });

    await harness.replay();

    expect(harness.statusOf("later")).toBe("accepted");
    expect(harness.undone).toEqual([ACCEPT_BATCH]);
    expect(harness.reverted).toEqual(["heading"]);
  });

  test("a member resolved elsewhere leaves its batch standing", async () => {
    const harness = replayHarness({
      rows: [
        acceptedDeletion("heading", ACCEPT_BATCH),
        acceptedDeletion("body", ACCEPT_BATCH),
      ],
      resolveResults: { body: "decided" },
    });

    await harness.replay();

    expect(harness.undone).toEqual([]);
    expect(harness.statusOf("heading")).toBe("accepted");
    expect(harness.statusOf("body")).toBe("accepted");
    expect(harness.reverted).toEqual([]);
  });
});

describe("a refused decision", () => {
  const entityId = "refused-decision";
  afterEach(() => useReviewStore.getState().resetSession(entityId));

  test.each([
    { reason: "applied_by_other", status: "accepted-by-other" },
    { reason: "held_in_draft", status: "accepted" },
    { reason: "session_ended", status: "pending" },
    { reason: "already_open", status: "pending" },
    { reason: "decided", status: undefined },
    { reason: "not_found", status: undefined },
  ] as const satisfies readonly {
    reason: DocxSuggestionRefusal;
    status: ReviewSuggestionStatus | undefined;
  }[])(
    "$reason leaves the card where the server has the suggestion",
    ({ reason, status }) => {
      const row = {
        ...acceptedDeletion("term", ACCEPT_BATCH),
        status: "pending" as const,
      };
      useReviewStore.getState().hydrateSuggestions(entityId, [row]);
      settleRefusedSuggestions(entityId, [{ id: row.id, reason }]);
      const settled = useReviewStore.getState().sessions[entityId]?.at(0);
      expect(settled?.status).toBe(status);
      expect(settled?.resumedFromDraft).toBe(
        reason === "held_in_draft" ? true : undefined,
      );
    },
  );
});
