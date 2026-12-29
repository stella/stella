/**
 * Applying one review change to the editor: every member operation in a
 * single document-operation batch, or none of them.
 */

import type { RefObject } from "react";

import { panic } from "better-result";

import {
  readReviewReplacements,
  REVIEW_REPLACEMENTS,
} from "@stll/api-contract/review-replacements";
import { pushEach } from "@stll/collections";
import type {
  DocxEditorRef,
  FolioAIEditApplyMode,
  FolioAIEditOperation,
  FolioAIEditSkipReason,
} from "@stll/folio-react";

import { mapReviewChangeMembers } from "@/components/ai-suggestions/review-bar.logic";
import type { ReviewChangeMembers } from "@/components/ai-suggestions/review-bar.logic";
import { readStandingClauses } from "@/components/ai-suggestions/review-standing-clause.logic";
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import { folioOperationBlockId } from "@/components/ai-suggestions/review-suggestion-builder";

const DOCUMENT_OPERATION_CONTRACT_VERSION = 1 as const;

// Folio's recovery guidance is broader than obsolescence. For example,
// an operation whose content an earlier one in its batch removed also
// recommends refreshing the document but can succeed when reviewed separately.
// Never silently retire those peers.
const SKIP_RESOLUTION = {
  missingBlock: "outdated",
  changedBlock: "outdated",
  ambiguousFind: "outdated",
  missingFind: "outdated",
  unsupportedBlock: "retry",
  unsupportedMode: "retry",
  atomicBatchRejected: "retry",
  preconditionFailed: "outdated",
  staleRange: "outdated",
  emptyOperation: "retry",
  pendingParagraphPropertyChange: "retry",
  pendingRunPropertyChange: "retry",
  noopOperation: "retry",
  documentVersionMismatch: "retry",
  documentNotEditable: "retry",
  payloadDoesNotFit: "retry",
  removedContent: "retry",
  splitsCharacter: "retry",
  protectedReference: "retry",
  missingStyle: "retry",
  missingNumbering: "retry",
  invalidResult: "retry",
  pendingDeletion: "retry",
  pendingParagraphMarkDeletion: "retry",
  pendingParagraphMarkInsertion: "retry",
  pendingTableInsertion: "retry",
  pendingTableChange: "retry",
  existingRevisionConflict: "retry",
  contentControlLock: "retry",
  insideFieldInstruction: "retry",
} as const satisfies Record<FolioAIEditSkipReason, "outdated" | "retry">;

export const isOutdatedApply = ({ status, skipReason }: ApplyOutcome) =>
  status === "skipped" && SKIP_RESOLUTION[skipReason] === "outdated";

type ApplyOutcomeFields = {
  revisionIds: readonly number[] | null;
  undoHandle: ReviewSuggestion["undoHandle"];
  /**
   * The apply mode the operation was actually applied with. Recorded on the
   * suggestion so a later re-apply (the revert-recovery path) restores the
   * change with the mode it was originally accepted under, not whatever mode
   * the picker happens to show now.
   */
  appliedMode: FolioAIEditApplyMode;
};

export type ApplyOutcome =
  | (ApplyOutcomeFields & {
      status: "accepted";
      /** Whether the accept put the text in, or found it standing there. */
      placement: "inserted" | "already-there";
      skipReason?: undefined;
    })
  | (ApplyOutcomeFields & {
      status: "skipped";
      skipReason: FolioAIEditSkipReason;
    });

type MemberApplyOutcome = {
  member: ReviewSuggestion;
  outcome: ApplyOutcome;
};

export type MemberApplyOutcomes = readonly [
  MemberApplyOutcome,
  ...MemberApplyOutcome[],
];

type DocumentOperationResult = ReturnType<
  DocxEditorRef["applyDocumentOperations"]
>;

export type ReviewChangeApplyEditor = {
  applyDocumentOperations: (
    options: Parameters<DocxEditorRef["applyDocumentOperations"]>[0],
  ) => Pick<DocumentOperationResult, "applied" | "skipped" | "undoHandle">;
  createAIEditSnapshot: DocxEditorRef["createAIEditSnapshot"];
  rejectAIEditOperation: DocxEditorRef["rejectAIEditOperation"];
  undoDocumentOperations: DocxEditorRef["undoDocumentOperations"];
};

export const skipEveryMember = (
  members: ReviewChangeMembers,
  mode: FolioAIEditApplyMode,
  skipReason:
    | FolioAIEditSkipReason
    | ((member: ReviewSuggestion) => FolioAIEditSkipReason),
): MemberApplyOutcomes =>
  mapReviewChangeMembers(members, (member) => ({
    member,
    outcome: {
      status: "skipped",
      revisionIds: null,
      undoHandle: null,
      appliedMode: mode,
      skipReason:
        typeof skipReason === "function" ? skipReason(member) : skipReason,
    },
  }));

type AppliedOperation = DocumentOperationResult["applied"][number];

const revisionIdsOf = (applied: AppliedOperation): readonly number[] | null =>
  applied.revisionIds ??
  (applied.revisionId === undefined ? null : [applied.revisionId]);

const undoLandedOperations = (
  editor: ReviewChangeApplyEditor,
  result: Pick<DocumentOperationResult, "applied" | "undoHandle">,
): void => {
  if (result.applied.length === 0) {
    return;
  }
  if (
    result.undoHandle !== null &&
    editor.undoDocumentOperations(result.undoHandle).status === "undone"
  ) {
    return;
  }
  const revisionIds: number[] = [];
  for (const applied of result.applied) {
    const ids = revisionIdsOf(applied);
    if (ids !== null) {
      pushEach(revisionIds, ids);
    }
  }
  if (revisionIds.length > 0) {
    editor.rejectAIEditOperation(revisionIds);
  }
};

export type ReviewChangeUndoEditor = Pick<
  ReviewChangeApplyEditor,
  "rejectAIEditOperation" | "undoDocumentOperations"
>;

// A revision id or undo handle only makes sense in the view that issued
// it. Folio refreshes its imperative handle even within the same view.
export const captureReviewEditor = (ref: RefObject<DocxEditorRef | null>) => {
  const current = ref.current?.getEditorRef()?.getView();
  const original = current ? new WeakRef(current) : null;
  return () => {
    const view = original?.deref();
    const editor = ref.current;
    return view !== undefined && editor?.getEditorRef()?.getView() === view
      ? editor
      : null;
  };
};

/**
 * Take a change's accepted operations back out of the document. Tracked marks
 * are rejected by revision id, which holds however the document moved since.
 * A direct-mode accept left no marks, so the batch's undo handle is the only
 * lever, and members accepted in one batch share it. Returns whether the
 * editor took everything back.
 */
export const undoAcceptedMembers = (
  editor: ReviewChangeUndoEditor | null,
  members: readonly Pick<ReviewSuggestion, "revisionIds" | "undoHandle">[],
): boolean => {
  const revisionIds = new Set<number>();
  for (const { revisionIds: memberRevisionIds } of members) {
    if (memberRevisionIds === null) {
      continue;
    }
    for (const id of memberRevisionIds) {
      revisionIds.add(id);
    }
  }
  if (revisionIds.size > 0) {
    return editor?.rejectAIEditOperation([...revisionIds]) === true;
  }
  const undoHandle =
    members.find((member) => member.undoHandle !== null)?.undoHandle ?? null;
  if (undoHandle === null) {
    return true;
  }
  return editor?.undoDocumentOperations(undoHandle).status === "undone";
};

type ReadStandingOptions = {
  editor: Pick<DocxEditorRef, "createAIEditSnapshot" | "getEditorRef">;
  /** The changes one action decides, so that the document is read once. */
  changes: readonly ReviewChangeMembers[];
  /** The review list the changes are from. */
  listed: readonly ReviewSuggestion[];
};

/** The suggestions among `changes` whose new clause stands in its place
 *  already. One is always a change of its own; only deletions are decided
 *  together. */
export const readStanding = ({
  editor,
  changes,
  listed,
}: ReadStandingOptions): ReadonlySet<string> =>
  readStandingClauses({
    editor,
    asked: changes.flatMap(([{ id, pendingOperation }, ...rest]) =>
      rest.length > 0 || pendingOperation === null
        ? []
        : [{ key: id, operation: pendingOperation }],
    ),
    listed: listed.flatMap(({ pendingOperation }) =>
      pendingOperation === null ? [] : [pendingOperation],
    ),
  });

type ApplyReviewChangeOptions = {
  editor: ReviewChangeApplyEditor;
  members: ReviewChangeMembers;
  /** Whether it is a clause that stands in its place already. */
  isStanding: boolean;
  mode: FolioAIEditApplyMode;
  author: string;
};

// A finding identifies whole paragraphs by both id and original text. A freshly
// created snapshot alone would allow an old clause to match inside newer text.
const validateReviewBatch = (
  operations: readonly FolioAIEditOperation[],
  snapshot: NonNullable<
    ReturnType<ReviewChangeApplyEditor["createAIEditSnapshot"]>
  >,
): FolioAIEditSkipReason | undefined => {
  const replacements = readReviewReplacements({
    type: REVIEW_REPLACEMENTS,
    operations,
  });
  if (!replacements) {
    return "atomicBatchRejected";
  }
  for (const operation of replacements) {
    const block = snapshot.blocks.find(({ id }) => id === operation.blockId);
    if (!block) {
      return "missingBlock";
    }
    if (block.kind === "diagnostic" || block.text.trim() !== operation.find) {
      return "changedBlock";
    }
  }
  return undefined;
};

/**
 * Apply a change's member operations as one batch.
 *
 * Members that target the same block send one operation and share its
 * revision ids. The batch is atomic from the reviewer's side: unless every
 * distinct operation applies, whatever landed is undone and every member is
 * skipped. Only a member whose own operation is outdated can be retired.
 *
 * Chat edits resolve against the snapshot the AI saw, not a fresh one off the live
 * editor: resolving a queued op against a recomputed snapshot can map its
 * block id to a different block than the AI intended. Grouping only puts
 * suggestions that share one snapshot into a change, so the first member's is
 * every member's. Grouped review replacements instead verify the full live
 * text at every target before they share one application and undo.
 */
export const applyReviewChange = ({
  editor,
  members,
  isStanding,
  mode,
  author,
}: ApplyReviewChangeOptions): MemberApplyOutcomes => {
  if (isStanding) {
    return mapReviewChangeMembers(members, (member) => ({
      member,
      outcome: {
        status: "accepted",
        placement: "already-there",
        revisionIds: null,
        undoHandle: null,
        appliedMode: mode,
      },
    }));
  }
  const [first] = members;
  const { reviewBatch } = first;
  if (
    members.some((member) => member.reviewBatch !== undefined) &&
    (members.length !== 1 ||
      first.origin !== "review" ||
      first.pendingOperation !== null)
  ) {
    return skipEveryMember(members, mode, "atomicBatchRejected");
  }
  const snapshot =
    reviewBatch === undefined
      ? (first.snapshot ?? editor.createAIEditSnapshot())
      : editor.createAIEditSnapshot();
  if (!snapshot) {
    return skipEveryMember(members, mode, "documentNotEditable");
  }

  const operationByBlock = new Map<string, FolioAIEditOperation>();
  if (reviewBatch !== undefined) {
    const reason = validateReviewBatch(reviewBatch, snapshot);
    if (reason !== undefined) {
      return skipEveryMember(members, mode, reason);
    }
  } else {
    for (const member of members) {
      const operation = member.pendingOperation;
      if (operation === null) {
        return skipEveryMember(members, mode, "documentNotEditable");
      }
      const blockId = folioOperationBlockId(operation);
      if (!operationByBlock.has(blockId)) {
        operationByBlock.set(blockId, operation);
      }
    }
  }
  const memberOperation = (member: ReviewSuggestion) =>
    member.pendingOperation === null
      ? undefined
      : operationByBlock.get(folioOperationBlockId(member.pendingOperation));
  const operations = [...(reviewBatch ?? operationByBlock.values())];

  const result = editor.applyDocumentOperations({
    undefinedReferences: "refuse",
    snapshot,
    batch: {
      version: DOCUMENT_OPERATION_CONTRACT_VERSION,
      mode,
      atomic: true,
      operations,
    },
    ...(author.length > 0 && { author }),
  });
  const appliedById = new Map(
    result.applied.map((applied) => [applied.id, applied]),
  );
  if (
    result.skipped.length > 0 ||
    result.applied.length !== operations.length ||
    operations.some((operation) => !appliedById.has(operation.id))
  ) {
    undoLandedOperations(editor, result);
    if (reviewBatch !== undefined) {
      const failure = result.skipped.find(
        ({ reason }) => reason !== "atomicBatchRejected",
      );
      return skipEveryMember(
        members,
        mode,
        failure?.reason ?? "atomicBatchRejected",
      );
    }
    const reasons = new Map(
      result.skipped.map(({ id, reason }) => [id, reason]),
    );
    return skipEveryMember(members, mode, (member) => {
      const operation = memberOperation(member);
      return operation === undefined
        ? "atomicBatchRejected"
        : (reasons.get(operation.id) ?? "atomicBatchRejected");
    });
  }

  if (reviewBatch !== undefined) {
    const revisions = result.applied.map(revisionIdsOf);
    const revisionIds = revisions.filter((ids) => ids !== null).flat();
    // A single undo path must cover the whole finding. Never keep a tracked
    // subset while leaving a direct edit behind on revert.
    if (
      revisionIds.length > 0
        ? revisions.some((ids) => ids === null || ids.length === 0)
        : result.undoHandle === null
    ) {
      undoLandedOperations(editor, result);
      return skipEveryMember(members, mode, "atomicBatchRejected");
    }
    return [
      {
        member: first,
        outcome: {
          status: "accepted",
          placement: "inserted",
          revisionIds: revisionIds.length > 0 ? revisionIds : null,
          undoHandle: result.undoHandle,
          appliedMode: revisionIds.length > 0 ? mode : "direct",
        },
      },
    ];
  }

  return mapReviewChangeMembers(members, (member) => {
    const operation = memberOperation(member);
    const applied =
      operation === undefined ? undefined : appliedById.get(operation.id);
    if (applied === undefined) {
      return panic("Every member's operation was checked as applied");
    }
    const revisionIds = revisionIdsOf(applied);
    return {
      member,
      outcome: {
        status: "accepted",
        placement: "inserted",
        revisionIds,
        undoHandle: result.undoHandle,
        appliedMode:
          mode === "tracked-changes" && revisionIds === null ? "direct" : mode,
      },
    };
  });
};
