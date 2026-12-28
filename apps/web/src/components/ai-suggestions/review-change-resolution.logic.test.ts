import { afterEach, describe, expect, test } from "bun:test";

import {
  captureDraft,
  closeDocxDraft,
  noteDraftRevert,
  noteDraftSaved,
  readDraftSuggestions,
  useDocxDraftStore,
} from "@/components/docx/docx-draft-suggestions";
import {
  acceptedDirectly,
  openTestDraft,
} from "@/components/docx/docx-draft-suggestions.test-fixtures";
import type { DocxSuggestionRefusal } from "@/lib/workspaces/queries/docx-suggestion-answers.logic";

import type { DocxResolveResult } from "./docx-suggestion-persistence";
import type { ReviewChangeUndoEditor } from "./review-change-apply.logic";
import {
  replayResolvedSuggestions,
  settleRefusedSuggestions,
} from "./review-change-resolution.logic";
import type { ReplayRow } from "./review-change-resolution.logic";
import { findLiveSuggestion, useReviewStore } from "./review-store";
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

const REPLAYED_DOCUMENT = "replayed-document";

type ReplayHarnessOptions = {
  rows: readonly ReplayRow[];
  resolveResults: Record<string, DocxResolveResult>;
  /** What the person does while the requests are on their way. */
  meanwhile?: () => void;
  /** Runs as a member the server took is opened there again. */
  onRevert?: () => void;
};

const replayHarness = ({
  rows,
  resolveResults,
  meanwhile,
  onRevert,
}: ReplayHarnessOptions) => {
  const undone: unknown[] = [];
  const reverted: string[] = [];
  const editor: ReviewChangeUndoEditor = {
    rejectAIEditOperation: () => true,
    undoDocumentOperations: (undoHandle) => {
      undone.push(undoHandle);
      return { status: "undone", undoHandle };
    },
  };
  const listed = rows.map((row) => ({
    ...row,
    readAppliedEditor: row.readAppliedEditor ?? (() => editor),
  }));
  useReviewStore.setState({ sessions: { [REPLAYED_DOCUMENT]: listed } });
  const readLive = (id: string) =>
    findLiveSuggestion(
      useReviewStore.getState().sessions[REPLAYED_DOCUMENT],
      id,
    );
  const replay = async () =>
    await replayResolvedSuggestions({
      entityId: REPLAYED_DOCUMENT,
      rows: listed,
      resolve: async (row) => {
        await Promise.resolve();
        meanwhile?.();
        return resolveResults[row.id] ?? "synced";
      },
      revert: async (row) => {
        reverted.push(row.id);
        onRevert?.();
        return await Promise.resolve("synced" as const);
      },
      run: async (_row, write) => await write(),
      readLive,
      updateSuggestion: (id, patch) =>
        useReviewStore
          .getState()
          .updateSuggestion(REPLAYED_DOCUMENT, id, patch),
    });
  const statusOf = (id: string) => readLive(id)?.status;
  return { replay, undone, reverted, statusOf };
};

describe("replaying resolutions made before the rows were persisted", () => {
  afterEach(() => {
    useDocxDraftStore.setState({ drafts: new Map() });
    useReviewStore.getState().resetSession(REPLAYED_DOCUMENT);
  });

  test("a failed member takes its whole accept batch back", async () => {
    const harness = replayHarness({
      rows: [
        acceptedDeletion("heading", ACCEPT_BATCH),
        acceptedDeletion("body", ACCEPT_BATCH),
      ],
      resolveResults: { body: "failed" },
    });

    const { reported } = await harness.replay();

    expect(reported).toContain("failed");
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
    const { apply, draft } = openTestDraft({ entityId: REPLAYED_DOCUMENT });
    const draftApply = apply(
      acceptedDirectly("heading"),
      acceptedDirectly("body"),
    );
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

    const { results, reported } = await harness.replay();

    // The save decides now; that the request failed is still on record.
    expect(results).toContain("failed");
    expect(reported).not.toContain("failed");
    expect(harness.reverted).toEqual([]);
    expect(harness.statusOf("heading")).toBe("accepted");
    expect(harness.statusOf("body")).toBe("accepted");
    expect(readDraftSuggestions(draft)).toEqual([
      { id: "heading", appliedMode: "direct" },
      { id: "body", appliedMode: "direct" },
    ]);
  });

  test("a change accepted once more meanwhile stands by that later apply", async () => {
    const { apply } = openTestDraft({ entityId: REPLAYED_DOCUMENT });
    const replayed = apply(acceptedDirectly("body"));
    const later = apply(acceptedDirectly("body"));
    const harness = replayHarness({
      rows: [
        { ...acceptedDeletion("body", ACCEPT_BATCH), draftApply: replayed },
      ],
      resolveResults: { body: "failed" },
      meanwhile: () => {
        replayed.takenOut = { rows: [] };
        useReviewStore.getState().updateSuggestion(REPLAYED_DOCUMENT, "body", {
          undoHandle: OTHER_ACCEPT_BATCH,
          draftApply: later,
        });
      },
    });

    await harness.replay();

    expect(harness.undone).toEqual([]);
    expect(harness.statusOf("body")).toBe("accepted");
  });

  test("a change that left the list with its thread stays in the draft", async () => {
    const { apply, draft } = openTestDraft({ entityId: REPLAYED_DOCUMENT });
    const draftApply = apply(
      acceptedDirectly("heading"),
      acceptedDirectly("body"),
    );
    const harness = replayHarness({
      rows: ["heading", "body"].map((id) => ({
        ...acceptedDeletion(id, ACCEPT_BATCH),
        draftApply,
      })),
      resolveResults: { body: "failed" },
      meanwhile: () =>
        useReviewStore.getState().resetSession(REPLAYED_DOCUMENT),
    });

    const { reported } = await harness.replay();

    expect(reported).not.toContain("failed");
    expect(harness.undone).toEqual([]);
    expect(harness.reverted).toEqual([]);
    expect(readDraftSuggestions(draft)).toEqual([
      { id: "heading", appliedMode: "direct" },
      { id: "body", appliedMode: "direct" },
    ]);
  });

  test("a late failure leaves the acceptance that a newer version recorded", async () => {
    const first = openTestDraft({ entityId: REPLAYED_DOCUMENT });
    const firstApply = first.apply(acceptedDirectly("heading"));
    const row = {
      ...acceptedDeletion("heading", null),
      draftApply: firstApply,
    };
    const harness = replayHarness({
      rows: [row],
      resolveResults: { heading: "failed" },
      meanwhile: () => {
        captureDraft(first.draft).noteStored();
        // Another editor replaces the first, where it is accepted once more.
        const second = openTestDraft({ entityId: REPLAYED_DOCUMENT });
        const draftApply = second.apply(acceptedDirectly("heading"));
        useReviewStore
          .getState()
          .appendSuggestions(REPLAYED_DOCUMENT, [{ ...row, draftApply }]);
        const copy = captureDraft(second.draft);
        noteDraftSaved(second.draft, copy.suggestions, new Set());
        copy.noteStored();
        closeDocxDraft(second.draft, "finalized");
        closeDocxDraft(first.draft, "finalized");
      },
    });

    await harness.replay();

    expect(harness.statusOf("heading")).toBe("accepted");
  });

  test("a late failure of an undone acceptance leaves the rejection that followed", async () => {
    const { apply } = openTestDraft({ entityId: REPLAYED_DOCUMENT });
    const draftApply = apply(acceptedDirectly("heading"));
    const harness = replayHarness({
      rows: [{ ...acceptedDeletion("heading", null), draftApply }],
      resolveResults: { heading: "failed" },
      meanwhile: () => {
        noteDraftRevert([draftApply]);
        useReviewStore
          .getState()
          .updateSuggestion(REPLAYED_DOCUMENT, "heading", {
            status: "rejected",
          });
      },
    });

    await harness.replay();

    expect(harness.statusOf("heading")).toBe("rejected");
  });

  test("a refused member has its place before the others are opened again", async () => {
    const placed: (ReviewSuggestionStatus | undefined)[] = [];
    const harness = replayHarness({
      rows: ["heading", "body", "note"].map((id) =>
        acceptedDeletion(id, ACCEPT_BATCH),
      ),
      resolveResults: { body: "failed", note: "applied_by_other" },
      onRevert: () => {
        placed.push(harness.statusOf("note"));
      },
    });

    await harness.replay();

    expect(harness.reverted).toEqual(["heading"]);
    expect(placed).toEqual(["accepted-by-other"]);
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

  test.each([
    { reason: "decided", status: undefined, drafted: ["heading"] },
    {
      reason: "applied_by_other",
      status: "accepted-by-other",
      drafted: ["heading"],
    },
    // It says nothing about the suggestion.
    {
      reason: "session_ended",
      status: "accepted",
      drafted: ["heading", "body"],
    },
  ] as const satisfies readonly {
    reason: DocxSuggestionRefusal;
    status: ReviewSuggestionStatus | undefined;
    drafted: readonly string[];
  }[])(
    "a member refused as $reason goes where the server has it and leaves its batch standing",
    async ({ reason, status, drafted }) => {
      const { apply, draft } = openTestDraft({ entityId: REPLAYED_DOCUMENT });
      const draftApply = apply(
        acceptedDirectly("heading"),
        acceptedDirectly("body"),
      );
      const harness = replayHarness({
        rows: ["heading", "body"].map((id) => ({
          ...acceptedDeletion(id, ACCEPT_BATCH),
          draftApply,
        })),
        resolveResults: { body: reason },
      });

      const { reported } = await harness.replay();

      // A change that stands until its next save has nothing to tell yet.
      expect(reported).toEqual(
        reason === "session_ended" ? ["synced"] : ["synced", reason],
      );
      expect(harness.undone).toEqual([]);
      expect(harness.statusOf("heading")).toBe("accepted");
      expect(harness.statusOf("body")).toBe(status);
      expect(harness.reverted).toEqual([]);
      expect(readDraftSuggestions(draft)).toEqual(
        drafted.map((id) => ({ id, appliedMode: "direct" })),
      );
    },
  );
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
