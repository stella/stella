/**
 * DOCX-suggestion persistence transport.
 *
 * The single entry point for every server write to a suggestion row: create,
 * resolve (accepted / rejected), revert, and the bulk reject a new chat thread
 * can issue. Each successful write that moves a row into or out of `pending`
 * also updates the hydration cache here, so no caller can write the server and
 * leave the cache listing a stale pending set.
 *
 * Resolve and revert classify the outcome, so the caller can reconcile the
 * review list and the editor accordingly:
 *
 *   - "synced"  the write landed; server and editor agree.
 *   - "maybe-in-draft"  a rejection landed, and the person's own unfinished
 *               draft may still contain the text.
 *   - "failed"  the request itself failed (network / server error), or could
 *               not be sent because the open draft was not saved.
 *   - a refusal the server left the row as it is and says why. The card takes
 *               the place the reason names; see `settleRefusedSuggestions`.
 *
 * Analytics capture is deliberately NOT done here: callers own the toast
 * and telemetry decision so a batch can surface a single toast for many
 * per-item results.
 */

import type { QueryClient } from "@tanstack/react-query";
import { Result, TaggedError } from "better-result";
import type { UnhandledException } from "better-result";

import { DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE } from "@stll/api-contract";
import { sleep } from "@stll/concurrency/sleep";
import type { FolioAIEditApplyMode } from "@stll/folio-react";

import {
  createdDocxSuggestionRows,
  DOCX_SUGGESTION_CACHE_WRITE,
  refetchDocxSuggestionsList,
  revertedDocxSuggestionRow,
  writeDocxSuggestionsCache,
} from "@/components/ai-suggestions/docx-suggestion-cache";
import { useReviewStore } from "@/components/ai-suggestions/review-store";
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import {
  addDraftSuggestion,
  type DraftApply,
  leftSavedDrafts,
  nameStoredSuggestions,
  readDraftVersion,
  readSavedDrafts,
  reportSessionEnded,
} from "@/components/docx/docx-draft-suggestions";
import type { ChatThreadId } from "@/features/chat/chat-thread-ref-types";
import { api } from "@/lib/api";
import { APIError, apiRetryDelayMs, unwrapApiResponse } from "@/lib/errors/api";
import { isUnauthorizedError } from "@/lib/errors/auth";
import { createSubmitIntent } from "@/lib/idempotency/idempotent-submit.logic";
import { toSafeId } from "@/lib/safe-id";
import { uploadFailureDisposition } from "@/lib/upload-queue";
import { createUuid } from "@/lib/uuid";
import {
  mayBeInOwnDraft,
  rejectRefusalsIn,
  resolveRefusalIn,
  revertRefusalIn,
} from "@/lib/workspaces/queries/docx-suggestion-answers.logic";
import type {
  DocxSuggestionRefusal,
  RefusedSuggestion,
} from "@/lib/workspaces/queries/docx-suggestion-answers.logic";
import { readDocxSuggestionCreatedAt } from "@/lib/workspaces/queries/docx-suggestions";

export type DocxResolveResult =
  "synced" | "maybe-in-draft" | "failed" | DocxSuggestionRefusal;

/** The open draft still holds the suggestion, and its save did not land. */
class SavedDraftHoldsSuggestionError extends TaggedError(
  "SavedDraftHoldsSuggestionError",
)<{
  message: string;
}> {}

type DocxSuggestionTarget = {
  queryClient: QueryClient;
  workspaceId: string;
  entityId: string;
};

// One immediate replay, then one after backoff for a connection still recovering.
// A later refusal cannot rule out an earlier commit.
const MAX_RECEIPT_REPLAYS = 2;
const sendWithReceipt = async <T>(
  target: DocxSuggestionTarget,
  send: () => Promise<T>,
  onFreshSuccess: (value: T) => Promise<void>,
  /** Asked right before each replay, after any pause. */
  mayReplay: () => boolean = () => true,
) => {
  for (let replays = 0; ; replays++) {
    const result = await Result.tryPromise({
      try: send,
      catch: (cause) => cause,
    });
    if (
      result.isOk() ||
      replays >= MAX_RECEIPT_REPLAYS ||
      !APIError.is(result.error) ||
      (result.error.transportKind !== "network" &&
        result.error.transportKind !== "timeout")
    ) {
      // A receipt confirms an earlier write. Another reviewer may already
      // have changed the row, so only a first response can patch the list.
      if (replays > 0) {
        await refetchDocxSuggestionsList(target);
      } else if (result.isOk()) {
        await onFreshSuccess(result.value);
      }
      return { result, unconfirmed: replays > 0 };
    }
    if (replays > 0) {
      await sleep(apiRetryDelayMs(replays - 1, result.error));
    }
    if (!mayReplay()) {
      // The lost response may still have been a commit.
      await refetchDocxSuggestionsList(target);
      return { result, unconfirmed: true };
    }
  }
};

type CreateDocxSuggestionsRequestArgs = DocxSuggestionTarget & {
  chatThreadId: ChatThreadId | undefined;
  suggestions: readonly ReviewSuggestion[];
  /** Whether an earlier round of the same request may have stored them. The
   *  rows may have been decided on since, so the pending list is read again. */
  mayBeStored?: boolean;
  /** Whether a save whose response was lost may be sent again; always, unless
   *  given. */
  mayReplay?: (() => boolean) | undefined;
};

const HTTP_BAD_REQUEST = 400;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_SERVER_ERROR_MIN = 500;

/** Whether the server turned the request down itself. After any other failure,
 *  one a gateway reports included, it may have done what was asked. */
const isAnsweredNo = (error: unknown): boolean =>
  APIError.is(error) &&
  error.status >= HTTP_BAD_REQUEST &&
  error.status < HTTP_SERVER_ERROR_MIN &&
  error.status !== HTTP_REQUEST_TIMEOUT;

export const CREATE_DOCX_SUGGESTIONS_ERROR = {
  pendingLimit: "pending-limit",
  /** Possibly stored. */
  uncertain: "uncertain",
  /** Not stored; the same request may pass later. */
  failed: "failed",
  /** Not stored, and the same request will not pass. */
  refused: "refused",
} as const;

export type CreateDocxSuggestionsError =
  | {
      type: typeof CREATE_DOCX_SUGGESTIONS_ERROR.pendingLimit;
      cause: unknown;
    }
  | { type: typeof CREATE_DOCX_SUGGESTIONS_ERROR.uncertain; cause: unknown }
  | { type: typeof CREATE_DOCX_SUGGESTIONS_ERROR.failed; cause: unknown }
  | { type: typeof CREATE_DOCX_SUGGESTIONS_ERROR.refused; cause: unknown };

type CreatedDocxSuggestions = {
  /** Server id for each client ref. */
  refToId: Record<string, string>;
  /** The server timestamp every row of this batch was persisted with. */
  createdAt: Date;
};

/** `null` when no suggestion carried an operation, so nothing was sent. */
type CreateDocxSuggestionsResult = Result<
  CreatedDocxSuggestions | null,
  CreateDocxSuggestionsError
>;

/**
 * Persist just-queued suggestions and return the server id for each client
 * ref. Suggestions without an operation have nothing to persist and are
 * skipped.
 */
export const createDocxSuggestionsRequest = async ({
  queryClient,
  workspaceId,
  entityId,
  chatThreadId,
  suggestions,
  mayBeStored = false,
  mayReplay,
}: CreateDocxSuggestionsRequestArgs): Promise<CreateDocxSuggestionsResult> => {
  const body = suggestions.flatMap((item) =>
    item.pendingOperation === null
      ? []
      : [
          {
            ref: item.id,
            opPayload: item.pendingOperation,
            comment: item.comment ?? null,
            severity: item.severity,
            area: item.area,
          },
        ],
  );
  const first = body.at(0);
  if (first === undefined) {
    return Result.ok(null);
  }

  // Suggestion refs already identify this immutable batch intent across retries.
  const intent = createSubmitIntent(() => first.ref);
  const request = intent.request();
  const { result, unconfirmed } = await sendWithReceipt(
    { queryClient, workspaceId, entityId },
    async () => {
      const response = await api["docx-suggestions"]({ workspaceId })
        .entity({ entityId })
        .put(
          { suggestions: body, originThreadId: chatThreadId ?? null },
          request,
        );
      return unwrapApiResponse(response);
    },
    async ({ items, createdAt }) => {
      if (mayBeStored) {
        await refetchDocxSuggestionsList({
          queryClient,
          workspaceId,
          entityId,
        });
        return;
      }
      await writeDocxSuggestionsCache({
        queryClient,
        workspaceId,
        entityId,
        write: {
          type: DOCX_SUGGESTION_CACHE_WRITE.enterPending,
          rows: createdDocxSuggestionRows({
            suggestions,
            created: items,
            createdAt: readDocxSuggestionCreatedAt(createdAt),
          }),
        },
      });
    },
    mayReplay,
  );
  if (unconfirmed && result.isErr()) {
    return Result.err({
      type: CREATE_DOCX_SUGGESTIONS_ERROR.uncertain,
      cause: result.error,
    });
  }
  if (Result.isError(result)) {
    // The server refuses a batch that would take the document past its
    // pending cap; those suggestions stay client-only, like any failed create.
    const pendingLimit =
      APIError.is(result.error) &&
      result.error.code === DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE;
    if (pendingLimit) {
      return Result.err({
        type: CREATE_DOCX_SUGGESTIONS_ERROR.pendingLimit,
        cause: result.error,
      });
    }
    if (!isAnsweredNo(result.error)) {
      return Result.err({
        type: CREATE_DOCX_SUGGESTIONS_ERROR.uncertain,
        cause: result.error,
      });
    }
    const mayPassLater =
      isUnauthorizedError(result.error) ||
      uploadFailureDisposition(result.error) === "retryable";
    return Result.err({
      type: mayPassLater
        ? CREATE_DOCX_SUGGESTIONS_ERROR.failed
        : CREATE_DOCX_SUGGESTIONS_ERROR.refused,
      cause: result.error,
    });
  }

  const { items } = result.value;
  const createdAt = readDocxSuggestionCreatedAt(result.value.createdAt);
  return Result.ok({
    refToId: Object.fromEntries(items.map(({ ref, id }) => [ref, id])),
    createdAt,
  });
};

type AdoptServerIdsOptions = {
  entityId: string;
  refToId: Record<string, string>;
  createdAt: Date;
};

/** The server has rows for queued suggestions: the review list and the open
 *  draft know them by its ids from now on. */
export const adoptServerIds = ({
  entityId,
  refToId,
  createdAt,
}: AdoptServerIdsOptions) => {
  useReviewStore.getState().reconcileServerIds(entityId, {
    refToId,
    createdAt,
  });
  nameStoredSuggestions(entityId, refToId);
};

/** The session an acceptance names. None once a version has its text: that
 *  session is over, and the acceptance is decided at once. */
const sessionToName = async (apply: DraftApply | undefined) => {
  if (apply === undefined) {
    return undefined;
  }
  const version = await readDraftVersion(apply.draft);
  return version?.applies.has(apply) ? undefined : apply.draft.sessionId;
};

type ResolveDocxSuggestionRequestArgs = DocxSuggestionTarget & {
  suggestionId: string;
  status: "accepted" | "rejected";
  /**
   * Apply mode the acceptance landed in. Required (non-null) for an
   * accept; ignored for a reject, where the server stores no mode.
   */
  appliedMode: FolioAIEditApplyMode | null;
  /**
   * The accept in an open edit session. The server then links the row to that
   * session and accepts it with the version that holds the text.
   */
  draftApply: DraftApply | undefined;
};

/**
 * Resolve a suggestion server-side as accepted or rejected. Builds the
 * discriminated body the endpoint expects (an accept carries its
 * `appliedMode`; a reject carries none).
 */
export const resolveDocxSuggestionRequest = async ({
  queryClient,
  workspaceId,
  entityId,
  suggestionId,
  status,
  appliedMode,
  draftApply,
}: ResolveDocxSuggestionRequestArgs): Promise<DocxResolveResult> => {
  const sessionId = await sessionToName(draftApply);
  const body =
    status === "accepted"
      ? {
          status,
          appliedMode: appliedMode ?? "tracked-changes",
          ...(sessionId !== undefined && {
            editSessionId: toSafeId<"desktopEditSession">(sessionId),
          }),
        }
      : { status };
  // The same suggestion can be accepted again after a revert. Each decision
  // owns a fresh receipt, shared only by its transport retry.
  const intent = createSubmitIntent(createUuid);
  const request = intent.request();
  if (body.status === "rejected") {
    const saved = await leftSavedDrafts(suggestionId);
    if (saved !== "left") {
      return saved;
    }
  }
  const { result } = await sendWithReceipt(
    { queryClient, workspaceId, entityId },
    async () => {
      const response = await api["docx-suggestions"]({ workspaceId })
        .entity({ entityId })
        .suggestion({ suggestionId })
        .resolve.patch(body, request);
      return unwrapApiResponse(response);
    },
    async ({ updated }) => {
      if (!updated) {
        await refetchDocxSuggestionsList({
          queryClient,
          workspaceId,
          entityId,
        });
        return;
      }
      await writeDocxSuggestionsCache({
        queryClient,
        workspaceId,
        entityId,
        write: {
          type: DOCX_SUGGESTION_CACHE_WRITE.leavePending,
          suggestionIds: [suggestionId],
        },
      });
    },
  );
  if (Result.isOk(result) && result.value.updated) {
    if (body.status === "accepted" && draftApply !== undefined) {
      addDraftSuggestion(
        { id: suggestionId, persisted: true, appliedMode: body.appliedMode },
        draftApply,
      );
    }
    return mayBeInOwnDraft(result.value) ? "maybe-in-draft" : "synced";
  }
  const answer =
    Result.isOk(result) && !result.value.updated
      ? resolveRefusalIn(result.value)
      : "failed";
  if (draftApply === undefined) {
    return answer;
  }
  // A version made of the draft meanwhile accepted what its last save named.
  const version = await readDraftVersion(draftApply.draft);
  if (version?.accepted.has(suggestionId)) {
    return "synced";
  }
  if (answer === "session_ended") {
    reportSessionEnded(draftApply.draft);
  }
  return answer;
};

type RevertDocxSuggestionRequestArgs = DocxSuggestionTarget & {
  suggestion: ReviewSuggestion;
};

/**
 * A revert adds a pending row, so beyond the resolve outcomes it can be
 * refused because the document is at its pending cap.
 */
type DocxRevertResult = DocxResolveResult | "pending-limit";

/**
 * Revert a resolved suggestion back to pending server-side, once the open
 * draft no longer holds it.
 */
export const revertDocxSuggestionRequest = async ({
  queryClient,
  workspaceId,
  entityId,
  suggestion,
}: RevertDocxSuggestionRequestArgs): Promise<DocxRevertResult> => {
  const saved = await leftSavedDrafts(suggestion.id);
  if (saved !== "left") {
    return saved;
  }
  const intent = createSubmitIntent(createUuid);
  const request = intent.request();
  const { result, unconfirmed } = await sendWithReceipt(
    { queryClient, workspaceId, entityId },
    async () => {
      const response = await api["docx-suggestions"]({ workspaceId })
        .entity({ entityId })
        .suggestion({ suggestionId: suggestion.id })
        .revert.patch(undefined, request);
      return unwrapApiResponse(response);
    },
    async ({ updated }) => {
      if (!updated) {
        await refetchDocxSuggestionsList({
          queryClient,
          workspaceId,
          entityId,
        });
        return;
      }
      const row = revertedDocxSuggestionRow(suggestion);
      if (row !== null) {
        await writeDocxSuggestionsCache({
          queryClient,
          workspaceId,
          entityId,
          write: {
            type: DOCX_SUGGESTION_CACHE_WRITE.enterPending,
            rows: [row],
          },
        });
      }
    },
  );
  if (Result.isError(result)) {
    // Reopening the row would take the document past its pending cap.
    return !unconfirmed &&
      APIError.is(result.error) &&
      result.error.code === DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE
      ? "pending-limit"
      : "failed";
  }
  return result.value.updated ? "synced" : revertRefusalIn(result.value);
};

type RejectPendingDocxSuggestionsRequestArgs = DocxSuggestionTarget & {
  suggestionIds: readonly string[];
};

type RejectedPending = {
  refused: readonly RefusedSuggestion[];
  /** What the ones that landed came to, together. */
  landed: "synced" | "maybe-in-draft";
};

/**
 * Reject every listed suggestion that is still open and in no saved draft. The
 * others come back with the reason, and the list is read again for them.
 */
export const rejectPendingDocxSuggestionsRequest = async ({
  queryClient,
  workspaceId,
  entityId,
  suggestionIds,
}: RejectPendingDocxSuggestionsRequestArgs): Promise<
  Result<RejectedPending, UnhandledException | SavedDraftHoldsSuggestionError>
> => {
  const saved = await readSavedDrafts(suggestionIds);
  if (saved.type === "failed") {
    return Result.err(
      new SavedDraftHoldsSuggestionError({
        message: "The open draft was not saved without the suggestions.",
      }),
    );
  }
  const kept = new Set(saved.refused.map(({ id }) => id));
  const sentIds = suggestionIds.filter((id) => !kept.has(id));
  if (sentIds.length === 0) {
    await refetchDocxSuggestionsList({ queryClient, workspaceId, entityId });
    return Result.ok({ refused: saved.refused, landed: "synced" });
  }
  // No chunking: create caps a document's pending rows at the same bound the
  // bulk reject body accepts, so every pending id fits in one request.
  const result = await Result.tryPromise(async () => {
    const entityApi = api["docx-suggestions"]({ workspaceId }).entity({
      entityId,
    });

    const response = await entityApi["reject-pending"].patch({
      suggestionIds: sentIds.map((id) => toSafeId<"docxSuggestion">(id)),
    });
    return unwrapApiResponse(response);
  });
  if (Result.isError(result)) {
    return Result.err(result.error);
  }
  const refused = [
    ...saved.refused,
    ...rejectRefusalsIn(result.value, sentIds),
  ];
  if (refused.length > 0) {
    await refetchDocxSuggestionsList({ queryClient, workspaceId, entityId });
  } else {
    await writeDocxSuggestionsCache({
      queryClient,
      workspaceId,
      entityId,
      write: {
        type: DOCX_SUGGESTION_CACHE_WRITE.leavePending,
        suggestionIds: result.value.rejectedIds,
      },
    });
  }
  return Result.ok({
    refused,
    landed: mayBeInOwnDraft(result.value) ? "maybe-in-draft" : "synced",
  });
};
