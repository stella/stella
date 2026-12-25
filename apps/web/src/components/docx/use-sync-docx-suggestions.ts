/**
 * useSyncDocxSuggestions — hydrate the in-memory review store from the
 * persisted DOCX suggestions on reload.
 *
 * Mirrors `use-sync-justifications`: run the list query, then in a sync
 * effect reconstruct each `ReviewSuggestion` from its stored `opPayload`
 * (reusing the same builders the live queue path uses) and merge into
 * the store. The store dedups by id, so re-running as the data settles
 * (or as the editor snapshot becomes ready) can't create duplicates and
 * never forces the review panel open.
 */

import type { RefObject } from "react";
import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";

import type { DocxEditorRef } from "@stll/folio-react";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { useReviewStore } from "@/components/ai-suggestions/review-store";
import type {
  ReviewSuggestion,
  ReviewSuggestionStatus,
} from "@/components/ai-suggestions/review-store";
import {
  buildPreview,
  folioOperationBlockId,
  folioOperationComment,
  previewFromOperation,
  summarizeOperation,
} from "@/components/ai-suggestions/review-suggestion-builder";
import type { SnapshotBlock } from "@/components/ai-suggestions/review-suggestion-builder";
import { withBlockContentHashes } from "@/components/ai-suggestions/snapshot-blocks";
import { parsePersistedDocxEdit } from "@/components/docx/operation-payload";
import { getTranslator } from "@/i18n/i18n-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { ClientTelemetryError } from "@/lib/errors/telemetry";
import { queryView } from "@/lib/query-view.logic";
import { docxSuggestionsOptions } from "@/lib/workspaces/queries/docx-suggestions";

import { readOpenDraft } from "./docx-draft-suggestions";

type UseSyncDocxSuggestionsInput = {
  workspaceId: string;
  entityId: string;
  editorRef: RefObject<Pick<DocxEditorRef, "createAIEditSnapshot"> | null>;
};

type ListedSuggestion = Awaited<
  ReturnType<NonNullable<ReturnType<typeof docxSuggestionsOptions>["queryFn"]>>
>["items"][number];

/**
 * A pending row already accepted in an unfinished draft is not open. While the
 * draft is open in this tab, the tab knows better than its last save.
 */
const readRowStatus = (
  {
    id,
    status,
    draftHolder,
  }: Pick<ListedSuggestion, "id" | "status" | "draftHolder">,
  openDraft: ReadonlySet<string> | null,
): ReviewSuggestionStatus => {
  if (openDraft !== null && draftHolder !== "other") {
    return openDraft.has(id) ? "accepted" : status;
  }
  switch (draftHolder) {
    case "self":
      return "accepted";
    case "other":
      return "accepted-by-other";
    case null:
      return status;
    default:
      draftHolder satisfies never;
      return panic(`Unhandled draft holder: ${String(draftHolder)}`);
  }
};

// Editor-readiness poll cadence and bound: the list query can resolve before
// the editor mounts and populates its blocks, so we retry until a snapshot
// appears, then give up (~3s) rather than leaving a timer running forever.
const SNAPSHOT_POLL_INTERVAL_MS = 150;
const SNAPSHOT_POLL_MAX_ATTEMPTS = 20;

export const useSyncDocxSuggestions = ({
  workspaceId,
  entityId,
  editorRef,
}: UseSyncDocxSuggestionsInput) => {
  const view = queryView(
    useQuery(docxSuggestionsOptions({ workspaceId, entityId })),
    // An empty list is an answer too: the last open suggestion was decided.
    { isEmpty: () => false },
  );
  const data = view.type === "items" ? view.items : undefined;

  // Bumped once the editor snapshot becomes available, to re-run hydration
  // against a ready editor (see the poll effect below).
  const [snapshotReadyTick, setSnapshotReadyTick] = useState(0);

  // Poll for editor readiness. If the query resolves first, the initial
  // hydration waits for a snapshot. Once
  // `createAIEditSnapshot()` returns non-null, bump the tick so hydration
  // re-runs against the ready editor. The store dedups by id, so the re-run
  // can't duplicate rows.
  useExternalSyncEffect(() => {
    if (!data) {
      return () => undefined;
    }
    if ((editorRef.current?.createAIEditSnapshot() ?? null) !== null) {
      return () => undefined;
    }

    let attempts = 0;
    const intervalId = window.setInterval(() => {
      attempts += 1;
      if ((editorRef.current?.createAIEditSnapshot() ?? null) !== null) {
        window.clearInterval(intervalId);
        setSnapshotReadyTick((tick) => tick + 1);
        return;
      }
      if (attempts >= SNAPSHOT_POLL_MAX_ATTEMPTS) {
        window.clearInterval(intervalId);
      }
    }, SNAPSHOT_POLL_INTERVAL_MS);

    return () => window.clearInterval(intervalId);
    // `editorRef` is a stable ref object (its identity never changes), so it
    // adds no re-runs; it satisfies the exhaustive-deps read of
    // `editorRef.current` inside the poll.
  }, [data, editorRef]);

  useExternalSyncEffect(() => {
    if (!data) {
      return;
    }

    const snapshot = editorRef.current?.createAIEditSnapshot() ?? null;
    if (snapshot === null) {
      return;
    }
    const snapshotBlocks = withBlockContentHashes(snapshot);
    const blocksById = new Map<string, SnapshotBlock>(
      snapshotBlocks.map((block) => [block.id, block]),
    );

    const openDraft = readOpenDraft(entityId);
    const items = data.items.flatMap((row): ReviewSuggestion[] => {
      // `opPayload` is intentionally opaque in the persistence schema. Parse
      // it again at this hydration boundary: rows can predate the server
      // validator, and a malformed operation must not crash every document
      // reader that opens the entity.
      const edit = parsePersistedDocxEdit(row.opPayload, row.origin);
      if (edit === null) {
        getAnalytics().captureError(
          new ClientTelemetryError({
            area: "docx-suggestion-hydration",
            message: "Persisted DOCX suggestion operation failed validation.",
          }),
          {
            fingerprintKey: "useSyncDocxSuggestions:ClientTelemetryError",
            scope: {
              type: "handler",
              handlerId: "useSyncDocxSuggestions:ClientTelemetryError",
            },
          },
        );
        return [];
      }
      const status = readRowStatus(row, openDraft);
      const base = {
        id: row.id,
        origin: row.origin,
        proposalBatchId: row.createdAt.toISOString(),
        severity: row.severity,
        area: row.area,
        status,
        // Only pending rows are listed, so an accepted one is in a draft.
        ...(status === "accepted" && {
          resumedFromDraft: true as const,
        }),
        applyMode: row.appliedMode,
        revisionIds: null,
        undoHandle: null,
        snapshot,
        persisted: true,
        createdAt: row.createdAt,
      };
      if ("unverified" in edit) {
        const { summary, comment, ...display } = edit.unverified;
        const t = getTranslator();
        return [
          {
            ...base,
            ...display,
            summary: [
              t("docxReview.notApplied"),
              t(summary.key, summary.values),
            ].join(" · "),
            comment: row.comment ?? comment,
            pendingOperation: null,
          },
        ];
      }

      const op = edit.pendingOperation ?? edit.reviewBatch.at(0);
      if (op === undefined) {
        return [];
      }
      const verified =
        edit.pendingOperation === null
          ? edit.reviewPreviews.at(0)
          : buildPreview(op, blocksById);
      // The document of a draft can hold the change already, so what it targets
      // may be gone. An open one without its target cannot be applied.
      const preview =
        verified ?? (status === "pending" ? null : previewFromOperation(op));
      if (!preview) {
        return [];
      }

      const blockId = folioOperationBlockId(op);
      const displayLabel = blocksById.get(blockId)?.displayLabel;
      const blockLabel =
        displayLabel !== undefined && displayLabel.length > 0
          ? displayLabel
          : undefined;
      const item: ReviewSuggestion = {
        ...base,
        ...edit,
        blockId,
        type: op.type,
        summary: summarizeOperation(op, blockLabel),
        preview,
      };
      if (blockLabel !== undefined) {
        item.blockLabel = blockLabel;
      }
      const comment = row.comment ?? folioOperationComment(op)?.text;
      if (comment !== undefined) {
        item.comment = comment;
      }
      return [item];
    });

    useReviewStore.getState().hydrateSuggestions(entityId, items);
  }, [data, editorRef, entityId, snapshotReadyTick]);

  return view;
};
