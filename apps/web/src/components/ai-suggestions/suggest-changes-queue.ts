import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";

import {
  DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE,
  DOCX_SUGGESTION_SURFACE,
  docxReviewScopeError,
} from "@stll/api-contract/chat-docx-suggestions";
import { executeFolioToolCall } from "@stll/folio-agents";
import type {
  FolioAgentBridge,
  FolioAgentToolOptions,
} from "@stll/folio-agents";
import type { FolioToolCallResultFor } from "@stll/folio-agents/tool-contract";
import type {
  FolioDocumentOperationBatch,
  FolioDocumentOperationResult,
} from "@stll/folio-core";
import type {
  FolioAIEditOperation,
  FolioAIEditSeverity,
  FolioAIEditSnapshot,
} from "@stll/folio-react";

import {
  adoptServerIds,
  CREATE_DOCX_SUGGESTIONS_ERROR,
  createDocxSuggestionsRequest,
  resolveDocxSuggestionRequest,
  revertDocxSuggestionRequest,
} from "@/components/ai-suggestions/docx-suggestion-persistence";
import { replayResolvedSuggestions } from "@/components/ai-suggestions/review-change-resolution.logic";
import { notifyReviewFeedback } from "@/components/ai-suggestions/review-feedback";
import { queueChatReview } from "@/components/ai-suggestions/review-inspector";
import { reviewOperationSkipReason } from "@/components/ai-suggestions/review-operation-utils";
import { reviewQueueBridge } from "@/components/ai-suggestions/review-queue-bridge";
import {
  serializeSuggestionWrite,
  trackReviewSessionWrite,
} from "@/components/ai-suggestions/review-session-writes";
import {
  REVIEW_SUGGESTION_ORIGIN,
  REVIEW_UNSPECIFIED_AREA,
  useReviewStore,
} from "@/components/ai-suggestions/review-store";
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import {
  buildPreview,
  folioOperationBlockId,
  folioOperationComment,
  summarizeOperation,
} from "@/components/ai-suggestions/review-suggestion-builder";
import type { SuggestChangesInput } from "@/components/ai-suggestions/run-document-calls";
import { withBlockContentHashes } from "@/components/ai-suggestions/snapshot-blocks";
import { SUGGEST_CHANGES_TOOL_NAME } from "@/components/chat/chat-ui-tools";
import { getTranslator } from "@/i18n/i18n-store";
import { getAnalytics } from "@/lib/analytics/provider";
import type { ChatThreadId } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { createUuid } from "@/lib/uuid";

/** Same options the API registered the file overlay's `suggest_changes` with. */
export const FILE_OVERLAY_TOOL_OPTIONS: FolioAgentToolOptions = {
  suggestChanges:
    DOCX_SUGGEST_CHANGES_OPTIONS_BY_SURFACE[
      DOCX_SUGGESTION_SURFACE.fileOverlay
    ],
};

type PreparedOperation = {
  /**
   * The operation as queued: folio's parsed op, re-keyed to {@link id} and
   * with inserted text cleaned of directive markers.
   */
  folio: FolioAIEditOperation;
  /**
   * Internal suggestion id, always generated: review-store entries must stay
   * unique across batches, and folio keeps a model-supplied operation id
   * verbatim (a model can reuse `op-1` on every call).
   */
  id: string;
  /** Id echoed to the model in `queued` / `skipped`: folio's operation id. */
  reportId: string;
};

// Defense-in-depth: even with the structural ops below, the model can
// still emit raw directive text inside `text` (older transcripts, or
// when it forgets to use the canonical op). Strip directive markers
// and unwrap `[[placeholders]]` so the text reads cleanly rather than
// landing in the doc as literal `@pagebreak` / `[[date]]` characters.
// Trim a leading `@directive` token from a line. Pure string-walking
// to avoid the regex backtracking warning the linter flags on
// `\s*`-flanked patterns even when the alternatives are fixed.
const DIRECTIVE_NAMES: readonly string[] = Object.freeze([
  "pagebreak",
  "signature",
  "signatures",
  "signature_block",
  "section",
  "paragraph",
  "clause",
  "schedule",
  "note",
  "recital",
  "recitals",
]);
const DIRECTIVE_NAME_CHAR_RE = /[a-z_]/iu;
const PLACEHOLDER_RE = /\[\[(?<inner>[^[\]]+?)\]\]/gu;
const CLAUSE_HEADING_RE = /^@clause +\d+ *"(?<title>[^"]*)" *$/iu;
const stripDirectivePrefix = (line: string): string => {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("@")) {
    return line;
  }
  let nameEnd = 1;
  while (
    nameEnd < trimmed.length &&
    DIRECTIVE_NAME_CHAR_RE.test(trimmed[nameEnd] ?? "")
  ) {
    nameEnd += 1;
  }
  if (nameEnd === 1) {
    return line;
  }
  const directive = trimmed.slice(1, nameEnd).toLowerCase();
  if (!DIRECTIVE_NAMES.includes(directive)) {
    return line;
  }
  // Require a word boundary (whitespace or end-of-line) right after
  // the directive name so we don't strip e.g. `@paragraphical`.
  const afterName = trimmed[nameEnd];
  if (afterName !== undefined && afterName !== " " && afterName !== "\t") {
    return line;
  }
  return trimmed.slice(nameEnd).trimStart().trimEnd();
};

const cleanDirectiveText = (text: string): string => {
  const lines = text.split("\n").map((line) => {
    const clauseMatch = CLAUSE_HEADING_RE.exec(line);
    if (clauseMatch) {
      return clauseMatch.groups?.["title"] ?? "";
    }
    return stripDirectivePrefix(line);
  });
  // Collapse runs of empty lines so stripped directives don't leave
  // huge gaps.
  const collapsed: string[] = [];
  for (const line of lines) {
    if (line.length === 0 && collapsed.at(-1)?.length === 0) {
      continue;
    }
    collapsed.push(line);
  }
  return collapsed
    .join("\n")
    .replace(PLACEHOLDER_RE, (_, inner: string) => inner.trim())
    .trim();
};

/**
 * Fold an emptied `replaceBlock` into the canonical `deleteBlock` (so the
 * model never has to pick between two operations) and strip directive
 * markers from inserted text. Every other operation queues as parsed.
 */
const normalizeQueuedOperation = (
  operation: FolioAIEditOperation,
): FolioAIEditOperation => {
  switch (operation.type) {
    case "insertAfterBlock":
    case "insertBeforeBlock":
      return { ...operation, text: cleanDirectiveText(operation.text) };
    case "replaceBlock": {
      const text = cleanDirectiveText(operation.text);
      if (text.length > 0) {
        return { ...operation, text };
      }
      return {
        id: operation.id,
        type: "deleteBlock",
        blockId: operation.blockId,
        ...(operation.comment !== undefined && { comment: operation.comment }),
        ...(operation.severity !== undefined && {
          severity: operation.severity,
        }),
        ...(operation.area !== undefined && { area: operation.area }),
        ...(operation.precondition !== undefined && {
          precondition: operation.precondition,
        }),
      };
    }
    // Cell texts are model-written prose like an inserted paragraph, so the
    // same directive markers can reach them.
    case "insertTable":
      return {
        ...operation,
        rows: operation.rows.map((row) => row.map(cleanDirectiveText)),
      };
    // Queued as parsed. A `splitBlock` / `mergeBlockWithNext` separator is the
    // whitespace the paragraph break stood in for, not prose: stripping it
    // through `cleanDirectiveText` would trim away the one space the join is
    // there to insert.
    case "replaceInBlock":
    case "replaceRange":
    case "commentOnRange":
    case "formatRange":
    case "setBlockParagraphProperties":
    case "deleteBlock":
    case "splitBlock":
    case "mergeBlockWithNext":
    case "commentOnBlock":
    case "insertSignatureTable":
    case "deleteTable":
    case "insertTableRow":
    case "deleteTableRow":
    case "insertTableColumn":
    case "deleteTableColumn":
    case "mergeTableCells":
    case "splitTableCell":
    case "deleteNote":
      return operation;
    default:
      operation satisfies never;
      return panic(`Unhandled operation: ${String(operation)}`);
  }
};

const prepareOperations = (
  operations: readonly FolioAIEditOperation[],
): PreparedOperation[] =>
  operations.map((operation, index) => {
    const id = `ai-docx-${String(index + 1)}-${createUuid()}`;
    return {
      folio: { ...normalizeQueuedOperation(operation), id },
      id,
      reportId: operation.id,
    };
  });

// The file-overlay `suggest_changes` options require `severity` / `area`,
// so folio's parser rejects a call without them; the fallbacks cover the
// contract's own optionality (a host queue can receive ops from elsewhere).
const inputOperationSeverity = (operation: {
  severity?: FolioAIEditSeverity | undefined;
}): FolioAIEditSeverity | "unspecified" => operation.severity ?? "unspecified";

const inputOperationArea = (operation: { area?: string | undefined }): string =>
  operation.area ?? REVIEW_UNSPECIFIED_AREA;

type QueueReviewSuggestionsOptions = {
  barEntityId: string | null;
  entityId: string;
  prepared: readonly PreparedOperation[];
  /**
   * Full editor snapshot the AI generated these ops against. Stored
   * on each suggestion so Accept resolves block ids against the
   * snapshot the AI saw — recomputing from the live editor on
   * every Accept would shift block ids after earlier accepts mutate
   * structure (insertAfterBlock appends a paragraph and renumbers
   * everything below it).
   */
  snapshot: FolioAIEditSnapshot | null;
};

/**
 * Register newly proposed review-mode operations in the local
 * review store as `pending`. They are NOT applied to the document;
 * the panel's Accept handler triggers the per-op apply (and unlock
 * prompt) when the user explicitly chooses to apply each one.
 */
const queueReviewSuggestions = ({
  barEntityId,
  entityId,
  prepared,
  snapshot,
}: QueueReviewSuggestionsOptions) => {
  const snapshotBlocks = snapshot ? withBlockContentHashes(snapshot) : [];
  const blocksById = new Map(snapshotBlocks.map((b) => [b.id, b]));
  const labelsById = new Map<string, string>();
  for (const b of snapshotBlocks) {
    if (b.displayLabel !== undefined && b.displayLabel.length > 0) {
      labelsById.set(b.id, b.displayLabel);
    }
  }
  const queuedIds: string[] = [];
  const skipped: FolioDocumentOperationResult["skipped"] = [];
  const proposalBatchId = createUuid();
  const items: ReviewSuggestion[] = prepared.flatMap(
    ({ id, reportId, folio }) => {
      const reason = reviewOperationSkipReason(
        folio,
        blocksById,
        snapshot?.anchors ?? {},
      );
      if (reason !== null) {
        skipped.push({ id: reportId, reason });
        return [];
      }
      const preview = buildPreview(folio, blocksById);
      if (!preview) {
        skipped.push({ id: reportId, reason: "missingBlock" });
        return [];
      }
      queuedIds.push(reportId);
      const blockLabel = labelsById.get(folioOperationBlockId(folio));
      const base: ReviewSuggestion = {
        id,
        operationId: reportId,
        origin: REVIEW_SUGGESTION_ORIGIN.chat,
        proposalBatchId,
        blockId: folioOperationBlockId(folio),
        type: folio.type,
        summary: summarizeOperation(folio, blockLabel),
        preview,
        severity: inputOperationSeverity(folio),
        area: inputOperationArea(folio),
        status: "pending",
        applyMode: null,
        revisionIds: null,
        undoHandle: null,
        pendingOperation: folio,
        snapshot,
      };
      if (blockLabel !== undefined) {
        base.blockLabel = blockLabel;
      }
      const folioComment = folioOperationComment(folio);
      if (folioComment) {
        base.comment = folioComment.text;
      }
      return [base];
    },
  );

  queueChatReview({ entityId, items, barEntityId });

  // `items` are the suggestions actually appended to the store (client
  // ids, folio op, comment, severity, area). The caller uses them to
  // build the background persist-create body; `queuedIds` stays the
  // model-facing echo.
  return { queuedIds, skipped, items };
};

type PersistQueuedSuggestionsOptions = {
  queryClient: QueryClient;
  workspaceId: string;
  entityId: string;
  chatThreadId: ChatThreadId | undefined;
  items: readonly ReviewSuggestion[];
};

/**
 * Persist just-queued suggestions server-side, then adopt the returned
 * server ids so a later accept / reject / revert writes the audit trail.
 *
 * Fire-and-forget and non-blocking: the in-memory review flow works
 * without this. Only acknowledged server ids can be resolved or reverted.
 * A lost acknowledgement triggers a bounded replay and a warning if
 * the outcome remains unknown.
 * Client ids are echoed as `ref`; `adoptServerIds` maps them back.
 * Returns the server ids, none when the batch is not known to be stored.
 */
const persistQueuedSuggestions = async ({
  queryClient,
  workspaceId,
  entityId,
  chatThreadId,
  items,
}: PersistQueuedSuggestionsOptions): Promise<readonly string[]> => {
  const result = await createDocxSuggestionsRequest({
    queryClient,
    workspaceId,
    entityId,
    chatThreadId,
    suggestions: items,
  });
  if (Result.isError(result)) {
    getAnalytics().captureError(result.error.cause, {
      fingerprintKey: "persistQueuedSuggestions:cause",
      scope: { type: "handler", handlerId: "persistQueuedSuggestions:cause" },
    });
    switch (result.error.type) {
      case CREATE_DOCX_SUGGESTIONS_ERROR.pendingLimit:
        notifyUserError(
          result.error,
          getTranslator()("docxReview.pendingLimitReached"),
        );
        return [];
      case CREATE_DOCX_SUGGESTIONS_ERROR.uncertain:
        notifyUserProblem(
          "reported",
          getTranslator()("docxReview.persistFailed"),
        );
        return [];
      case CREATE_DOCX_SUGGESTIONS_ERROR.failed:
        return [];
      default:
        result.error satisfies never;
        return panic("Unhandled DOCX suggestion create error");
    }
  }
  if (result.value === null) {
    return [];
  }
  const { refToId, createdAt } = result.value;
  adoptServerIds({ entityId, refToId, createdAt });

  // Persist-window replay: the user can accept / reject a suggestion in the
  // gap between queueing it and this create response landing. Those
  // resolutions ran against a not-yet-`persisted` row, so they never hit
  // the server. Now that the rows exist (ids just reconciled in), replay any
  // that are already TERMINAL so the server matches the editor. Fires in
  // parallel; a single failure surfaces one toast + telemetry.
  //
  // A row still `"applying"` at this point (an accept that claimed the card
  // but hasn't run its zero-delay editor apply yet) is deliberately NOT
  // replayed here: `acceptChange` owns it end-to-end — after its unlock/paint
  // await it re-reads the row, follows this same id reconcile, and fires the
  // resolve itself once the apply lands. Replaying an in-flight `applying` row
  // would double-resolve it (and we don't yet know its final status /
  // appliedMode), so only `accepted` / `rejected` rows are eligible.
  // Widened to string: the create response ids are branded SafeIds, but the
  // review store keys suggestions by plain string id, so the membership test
  // below compares against `item.id: string`.
  const serverIds = new Set<string>(Object.values(refToId));
  const session = useReviewStore.getState().sessions[entityId];
  if (session === undefined) {
    return [...serverIds];
  }
  const replayTargets = session.filter(
    (item): item is ReviewSuggestion & { status: "accepted" | "rejected" } =>
      serverIds.has(item.id) &&
      (item.status === "accepted" || item.status === "rejected"),
  );
  if (replayTargets.length === 0) {
    return [...serverIds];
  }
  const { results, reported } = await replayResolvedSuggestions({
    entityId,
    rows: replayTargets,
    resolve: async (row) =>
      await resolveDocxSuggestionRequest({
        queryClient,
        workspaceId,
        entityId,
        suggestionId: row.id,
        status: row.status,
        appliedMode: row.applyMode ?? "tracked-changes",
        draftApply: row.draftApply,
      }),
    revert: async (row) =>
      await revertDocxSuggestionRequest({
        queryClient,
        workspaceId,
        entityId,
        suggestion: row,
      }),
    readLive: (id) =>
      useReviewStore
        .getState()
        .sessions[entityId]?.find((candidate) => candidate.id === id),
    updateSuggestion: (id, patch) => {
      useReviewStore.getState().updateSuggestion(entityId, id, patch);
    },
    run: async (row, write) =>
      await serializeSuggestionWrite({
        reviewSessionId: entityId,
        suggestionId: row.id,
        write,
      }),
  });
  if (results.includes("failed")) {
    getAnalytics().captureError(
      new Error("DOCX suggestion resolution replay failed to persist"),
      {
        fingerprintKey: "persistQueuedSuggestions:Error",
        scope: { type: "handler", handlerId: "persistQueuedSuggestions:Error" },
      },
    );
  }
  notifyReviewFeedback(reported, getTranslator());
  return [...serverIds];
};

/** Who asked for the changes: a cloud chat's model, or a run on the computer. */
export const SUGGEST_CHANGES_CALLER = {
  cloud: "cloud",
  run: "run",
} as const;
export type SuggestChangesCaller =
  (typeof SUGGEST_CHANGES_CALLER)[keyof typeof SUGGEST_CHANGES_CALLER];

type MakeSuggestChangesOptions = {
  barEntityId: string | null;
  caller: SuggestChangesCaller;
  /** Null while no document is open. */
  editorBridge: FolioAgentBridge | null;
  input: SuggestChangesInput;
  /** The document as this page last sent it to a cloud chat's model. */
  lastSent: FolioAIEditSnapshot | null;
  reviewEntityId: string | undefined;
  /** Where suggestions are saved; null for a document that no matter keeps. */
  store: Omit<PersistQueuedSuggestionsOptions, "items"> | null;
};

type SnapshotOptions = Pick<
  MakeSuggestChangesOptions,
  "caller" | "editorBridge" | "lastSent"
>;

/**
 * The one text the operations are parsed, checked and queued against. A cloud
 * chat's model read what this page last sent, so folio stamps each operation's
 * precondition against that text. A run's page may have sent nothing (another
 * tab did, or it was reloaded), or something older, so the run's operations
 * meet the document as it stands: their own content hashes say whether a
 * paragraph is still the one the run read.
 */
const snapshotFor = ({ caller, editorBridge, lastSent }: SnapshotOptions) => {
  switch (caller) {
    case SUGGEST_CHANGES_CALLER.cloud:
      return lastSent ?? editorBridge?.snapshot() ?? null;
    case SUGGEST_CHANGES_CALLER.run:
      return editorBridge?.snapshot() ?? null;
    default:
      caller satisfies never;
      return panic("Unknown suggest_changes caller");
  }
};

/** Take back a run's suggestions that were not saved: it is told of none. */
const dropUnsaved = (
  reviewEntityId: string,
  items: readonly ReviewSuggestion[],
) => {
  const ids = new Set(items.map(({ id }) => id));
  useReviewStore
    .getState()
    .replaceSuggestions(reviewEntityId, (row) =>
      ids.has(row.id) && row.status === "pending" ? null : row,
    );
};

/**
 * The one way a `suggest_changes` call is made over a file: the batch is
 * parked in the review panel and saved, and the editor is not touched. The
 * user reviews each suggestion in the panel, and the accept-time apply checks
 * it against the live document again.
 */
export const makeSuggestChanges = ({
  barEntityId,
  caller,
  editorBridge,
  input,
  lastSent,
  reviewEntityId,
  store,
}: MakeSuggestChangesOptions) => {
  let stored: Promise<readonly string[]> = Promise.resolve([]);
  const snapshot = snapshotFor({ caller, editorBridge, lastSent });
  const place = (batch: FolioDocumentOperationBatch) => {
    if (reviewEntityId === undefined) {
      return null;
    }
    // Each pending suggestion carries the snapshot for Accept's resolver:
    // recomputing on each Accept would shift block ids after earlier accepts
    // mutate structure.
    const { queuedIds, skipped, items } = queueReviewSuggestions({
      barEntityId,
      entityId: reviewEntityId,
      prepared: prepareOperations(batch.operations),
      snapshot,
    });
    // Saved in the background, so the suggestions survive a reload with an
    // audit trail and the caller gets its `queued` ids at once. A cloud chat's
    // batch that fails to save stays in this page alone (no server ids, so
    // resolve and revert never call the server).
    if (store !== null && items.length > 0) {
      stored = persistQueuedSuggestions({ ...store, items }).then((ids) => {
        if (caller === SUGGEST_CHANGES_CALLER.run && ids.length === 0) {
          dropUnsaved(reviewEntityId, items);
        }
        return ids;
      });
      detached(
        trackReviewSessionWrite(
          reviewEntityId,
          stored.then(() => undefined),
        ),
        "suggest-changes-queue.persist",
      );
    }
    return { queued: queuedIds.map((id) => ({ id })), skipped };
  };
  const output: FolioToolCallResultFor<typeof SUGGEST_CHANGES_TOOL_NAME> =
    docxReviewScopeError(input) ??
    (editorBridge === null || snapshot === null
      ? { ok: false, error: "No document is open." }
      : executeFolioToolCall(
          SUGGEST_CHANGES_TOOL_NAME,
          input,
          {
            ...editorBridge,
            snapshot: () => snapshot,
            applyDocumentOperations: reviewQueueBridge(place),
          },
          FILE_OVERLAY_TOOL_OPTIONS,
        ));
  return { output, stored };
};
