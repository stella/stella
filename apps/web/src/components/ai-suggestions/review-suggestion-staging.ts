import type { DocxEditorRef, FolioAIEditSnapshot } from "@stll/folio-react";

import {
  groupReviewChanges,
  orderSuggestionsByDocumentPosition,
} from "./review-bar.logic";
import type { ReviewSuggestion } from "./review-store";
import { folioOperationBlockId } from "./review-suggestion-builder";

const DOCUMENT_OPERATION_CONTRACT_VERSION = 1 as const;

type ReviewSuggestionStagingEditor = {
  applyDocumentOperations: (
    options: Parameters<DocxEditorRef["applyDocumentOperations"]>[0],
  ) => Pick<
    ReturnType<DocxEditorRef["applyDocumentOperations"]>,
    "applied" | "undoHandle" | "skipped"
  >;
  getSuggestions: DocxEditorRef["getSuggestions"];
  rejectSuggestion: DocxEditorRef["rejectSuggestion"];
};

type StageReviewSuggestionsOptions = {
  canStage: boolean;
  editor: ReviewSuggestionStagingEditor;
  managedSuggestionIds: Set<string>;
  suggestions: readonly ReviewSuggestion[];
  updateSuggestion: (
    id: string,
    patch: Partial<
      Pick<ReviewSuggestion, "revisionIds" | "undoHandle" | "previewRefused">
    >,
  ) => void;
};

// Keep each review decision together, including deletion runs. A replacement
// can also share a target block, or link distant paragraphs with a move ID.
// Discover the links in document order, then stage in the original order.
const previewUnits = (
  items: ReviewSuggestion[],
  snapshot: FolioAIEditSnapshot,
) => {
  const ordered = orderSuggestionsByDocumentPosition(items, snapshot.blocks);
  const links = new Map<string, ReviewSuggestion>();
  const unitOf = new Map<ReviewSuggestion, Set<ReviewSuggestion>>();
  for (const { members } of groupReviewChanges(ordered, snapshot.blocks)) {
    const unit = new Set(members);
    const link = (key: string) => {
      const earlier = links.get(key);
      if (earlier === undefined) {
        links.set(key, members[0]);
        return;
      }
      const linked = unitOf.get(earlier);
      if (linked === undefined) {
        return;
      }
      for (const item of linked) {
        unit.add(item);
      }
    };
    for (const { pendingOperation: op } of members) {
      if (op === null) {
        continue;
      }
      link(`block:${folioOperationBlockId(op)}`);
      const moveId = "moveId" in op ? op.moveId : undefined;
      if (moveId !== undefined) {
        link(`move:${moveId}`);
      }
    }
    for (const item of unit) {
      unitOf.set(item, unit);
    }
  }
  const units = new Map<Set<ReviewSuggestion>, ReviewSuggestion[]>();
  for (const item of items) {
    const key = unitOf.get(item);
    if (!key) {
      return [items];
    }
    const group = units.get(key);
    if (group) {
      group.push(item);
    } else {
      units.set(key, [item]);
    }
  }
  return [...units.values()];
};

/**
 * Put pending proposals into Folio's native `suggested` mode. These changes
 * participate in real layout and pagination, but Folio excludes them from a
 * serialized DOCX until the reviewer accepts them.
 */
export const stageReviewSuggestions = ({
  canStage,
  editor,
  managedSuggestionIds,
  suggestions,
  updateSuggestion,
}: StageReviewSuggestionsOptions): void => {
  const liveSuggestionIds = new Set(
    editor.getSuggestions().map((suggestion) => suggestion.suggestionId),
  );
  const desiredSuggestionIds = new Set(
    suggestions.flatMap((suggestion) =>
      suggestion.status === "pending" && suggestion.pendingOperation !== null
        ? [suggestion.pendingOperation.id]
        : [],
    ),
  );

  // The editor outlives a review-session reset. Remove only suggestions this
  // bridge previously staged; unrelated user-authored Folio suggestions must
  // remain untouched.
  for (const suggestionId of managedSuggestionIds) {
    if (desiredSuggestionIds.has(suggestionId)) {
      continue;
    }
    if (
      !liveSuggestionIds.has(suggestionId) ||
      editor.rejectSuggestion(suggestionId)
    ) {
      managedSuggestionIds.delete(suggestionId);
      liveSuggestionIds.delete(suggestionId);
    }
  }

  // Reclaim matching suggestions after an effect restart without claiming
  // any native suggestion that is absent from the active review session.
  for (const suggestionId of desiredSuggestionIds) {
    if (liveSuggestionIds.has(suggestionId)) {
      managedSuggestionIds.add(suggestionId);
    }
  }

  if (!canStage) {
    return;
  }

  const groups = new Map<FolioAIEditSnapshot, ReviewSuggestion[]>();
  for (const item of suggestions) {
    const operation = item.pendingOperation;
    const snapshot = item.snapshot;
    if (
      item.status !== "pending" ||
      operation === null ||
      snapshot === null ||
      liveSuggestionIds.has(operation.id)
    ) {
      continue;
    }
    const group = groups.get(snapshot);
    if (group === undefined) {
      groups.set(snapshot, [item]);
    } else {
      group.push(item);
    }
  }

  const stage = (
    snapshot: FolioAIEditSnapshot,
    items: ReviewSuggestion[],
    isolated: boolean,
  ) => {
    const result = editor.applyDocumentOperations({
      undefinedReferences: "refuse",
      snapshot,
      batch: {
        version: DOCUMENT_OPERATION_CONTRACT_VERSION,
        mode: "suggested",
        ...(isolated && items.length > 1 ? { atomic: true } : {}),
        operations: items.flatMap((item) =>
          item.pendingOperation === null
            ? []
            : [
                {
                  ...item.pendingOperation,
                  suggestionId: item.pendingOperation.id,
                },
              ],
        ),
      },
    });
    // A canonical refusal rejects even unrelated operations. Only isolate
    // proposals if none landed. Never replay a partial or a stale result.
    if (
      result.applied.length === 0 &&
      result.skipped.length === items.length &&
      result.skipped.every(
        (skip) =>
          skip.reason === "unsupportedBlock" &&
          skip.canonicalRefusal?.condition === "invalidRequest",
      )
    ) {
      if (!isolated && items.length > 1) {
        const units = previewUnits(items, snapshot);
        if (units.length > 1) {
          for (const unit of units) {
            stage(snapshot, unit, true);
          }
          return;
        }
      }
      for (const item of items) {
        if (item.previewRefused !== true) {
          updateSuggestion(item.id, { previewRefused: true });
        }
      }
      return;
    }
    for (const applied of result.applied) {
      const item = items.find(
        (candidate) => candidate.pendingOperation?.id === applied.id,
      );
      if (item === undefined) {
        continue;
      }
      const suggestionId = item.pendingOperation?.id;
      if (suggestionId !== undefined) {
        managedSuggestionIds.add(suggestionId);
      }
      updateSuggestion(item.id, {
        revisionIds: applied.revisionIds ?? null,
        undoHandle: result.undoHandle,
        ...(item.previewRefused === true ? { previewRefused: false } : {}),
      });
    }
  };
  for (const [snapshot, items] of groups) {
    stage(snapshot, items, false);
  }
};
