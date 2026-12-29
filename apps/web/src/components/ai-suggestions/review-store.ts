/**
 * Review store — holds pending AI-edit suggestions per active
 * document while the user reviews them in the document-review facet.
 *
 * Lives in memory only (no persistence): a thread reset, document
 * close, or page reload clears the session, matching the user
 * preference that rejected items stay struck-through "until thread
 * reset".
 */

import { create } from "zustand";

import type {
  DocxEditorRef,
  FolioAIBlockPreviewRun,
  FolioAIEditApplyMode,
  FolioAIEditOperation,
  FolioAIEditSeverity,
  FolioAIEditSnapshot,
  FolioAISignatureParty,
} from "@stll/folio-react";

import type {
  DocxDraft,
  DraftApply,
} from "@/components/docx/docx-draft-suggestions";

import type { ReviewChangeUndoEditor } from "./review-change-apply.logic";

type DocumentOperationUndoHandle = NonNullable<
  ReturnType<DocxEditorRef["applyDocumentOperations"]>["undoHandle"]
>;

export const REVIEW_UNSPECIFIED_AREA = "Unspecified";
export type ReviewSeverityKey = FolioAIEditSeverity | "unspecified";

export type ReviewSuggestionStatus =
  | "pending"
  | "applying"
  | "accepted"
  /** Accepted in another person's draft, which only they can finish or undo. */
  | "accepted-by-other"
  | "rejected"
  | "skipped";

/**
 * Redline preview captured at queue time so the review card
 * can render an in-place mini-diff per suggestion without touching
 * the document. Carries just enough surrounding text for the
 * reviewer to recognise where the change lands; the source of
 * truth for "what will actually happen" is `pendingOperation`.
 */
export type ReviewSuggestionPreview =
  | { type: "unverified"; before: string; after: string }
  | {
      type: "replaceInBlock";
      contextBefore: string;
      before: string;
      after: string;
      contextAfter: string;
      sourceRuns?: readonly FolioAIBlockPreviewRun[];
      contextStart?: number;
      matchStart?: number;
      matchEnd?: number;
      contextEnd?: number;
    }
  | {
      type: "replaceBlock";
      before: string;
      after: string;
      sourceRuns?: readonly FolioAIBlockPreviewRun[];
    }
  | {
      type: "deleteBlock";
      before: string;
      sourceRuns?: readonly FolioAIBlockPreviewRun[];
    }
  | {
      type: "insertBeforeBlock" | "insertAfterBlock";
      /** Short excerpt of the adjacent block to anchor the insertion. */
      anchor: string;
      after: string;
      anchorRuns?: readonly FolioAIBlockPreviewRun[];
      anchorEnd?: number;
    }
  | {
      type: "commentOnBlock";
      /** Block excerpt the comment hangs off (or the optional quote). */
      anchor: string;
      anchorRuns?: readonly FolioAIBlockPreviewRun[];
      anchorEnd?: number;
    }
  | {
      type: "insertSignatureTable";
      /** Short excerpt of the anchor block the table will sit beside. */
      anchor: string;
      anchorRuns?: readonly FolioAIBlockPreviewRun[];
      anchorEnd?: number;
      /** The parties, in column order; the preview names them. */
      parties: readonly FolioAISignatureParty[];
      /** "after" (default) or "before" the anchor block. */
      position: "after" | "before";
    };

/**
 * Where a proposal came from. A document review stages each finding's fix as
 * a suggestion of its own; everything else on the document was proposed in the
 * chat over it. The review facet groups by this, so it is a named origin
 * rather than an "is this from a review" flag.
 */
export const REVIEW_SUGGESTION_ORIGIN = {
  chat: "chat",
  review: "review",
} as const;

type ReviewSuggestionOrigin =
  (typeof REVIEW_SUGGESTION_ORIGIN)[keyof typeof REVIEW_SUGGESTION_ORIGIN];

export type ReviewSuggestion = {
  /** Client-generated suggestion id (uuid); unique across every batch. */
  id: string;
  /**
   * The operation id the chat tool echoed to the model for this suggestion
   * (folio's operation id). A model may reuse one across calls, so it is a
   * lookup key for "which entity did this tool call queue into", never the
   * store identity.
   */
  operationId?: string | undefined;
  /** Which surface proposed this change. */
  origin: ReviewSuggestionOrigin;
  /**
   * The proposal this suggestion arrived in: one `suggest_changes` call while
   * queued live, one server insert once hydrated (the rows of one insert share
   * its `created_at`). Only suggestions of one proposal are decided together.
   */
  proposalBatchId: string;
  /** Block id the suggestion targets. */
  blockId: string;
  /**
   * Human label for the block (e.g. "čl. 2.3", "7.1") taken from
   * the snapshot the AI saw. Used in the card's meta row to anchor
   * the suggestion in the document; absent when the block had no
   * label set.
   */
  blockLabel?: string | undefined;
  /** Operation type (replaceInBlock, deleteBlock, ...). */
  type: string;
  /** Pre-formatted human summary, e.g. `Replace "30 days" with "45 days"`. */
  summary: string;
  /**
   * Redline-shaped preview the review card renders inline. Captured at
   * queue time from the snapshot we sent to the AI; immutable
   * afterwards (the document may have moved on, but the preview
   * still represents what the AI proposed against the snapshot
   * the user saw).
   */
  preview: ReviewSuggestionPreview;
  /** Optional reviewer comment text from the AI. */
  comment?: string | undefined;
  severity: ReviewSeverityKey;
  area: string;
  status: ReviewSuggestionStatus;
  /**
   * Apply mode actually used for this op. `null` until the op is
   * applied (or skipped); thereafter immutable.
   */
  applyMode: FolioAIEditApplyMode | null;
  /**
   * Tracked-change revision ids from the editor. Present when the
   * op has been applied in `tracked-changes` mode. Replace
   * operations carry two ids (deletion side + insertion side); a
   * plain insert/delete carries one. Pass the whole list to
   * accept/reject so every mark belonging to this op is cleared
   * together.
   */
  revisionIds: readonly number[] | null;
  /** Transactional handle for reversing the committed operation batch. */
  undoHandle: DocumentOperationUndoHandle | null;
  /** In-memory undo belongs to the applying view, which may differ from the proposing view. */
  readAppliedEditor?: (() => ReviewChangeUndoEditor | null) | undefined;
  /**
   * The editor-shaped operation, kept on the suggestion for the
   * lifetime of the session. The accept path feeds this to
   * `editor.applyDocumentOperations` when the user accepts. Retained
   * after Accept / Reject so a later "Revert" can put the
   * suggestion back into the pending queue without losing the
   * original op spec.
   */
  pendingOperation: FolioAIEditOperation | null;
  /** A multi-clause finding has one decision. Never offer its first edit alone. */
  reviewBatch?: readonly FolioAIEditOperation[];
  reviewPreviews?: readonly ReviewSuggestionPreview[];
  /**
   * The snapshot the AI saw when it generated this op. Stored per
   * batch (suggestions from the same tool call share the
   * reference), used by the apply path so the resolver always
   * looks up blockIds against the snapshot they were generated
   * for. Recomputing the snapshot from the live editor on each
   * Accept would break anchors after earlier accepts shift block
   * positions or insert new blocks.
   */
  snapshot: FolioAIEditSnapshot | null;
  /** The document could not stage this pending change. The card keeps its text. */
  previewRefused?: boolean;
  /** Reason a `skipped` suggestion failed to apply. */
  skipReason?: string | undefined;
  /**
   * `true` once a server-side row exists for this suggestion (set by
   * `reconcileServerIds` after the background create, or by
   * `hydrateSuggestions` on reload). Gates every persistence call:
   * accept / reject / revert only hit the server when `persisted` is
   * `true`. Absent / `false` means the suggestion is in-memory only
   * (persistence unavailable or the create failed), so it behaves
   * exactly like the pre-persistence flow — the graceful-degradation
   * guarantee.
   */
  persisted?: boolean | undefined;
  /**
   * When the server persisted this suggestion, set together with `persisted`.
   * Every row of one create shares it, and a revert re-enters the pending
   * list with it, so one proposal batch stays one batch.
   */
  createdAt?: Date | undefined;
  /** The accept in the open edit session's undo history, until that session ends. */
  draftApply?: DraftApply | undefined;
  /** That accept once a version has its text but did not record it, because the
   *  suggestion had no row yet. The request that records it may still fail. */
  publishedApply?: DraftApply | undefined;
  /** Accepted because this person's unfinished draft already holds the text. */
  resumedFromDraft?: true | undefined;
  /** Whether its rejection still has to say that the person's own unfinished
   *  draft may contain the text. */
  draftNotice?: DraftNotice | undefined;
};

export type DraftNotice =
  | { type: "due" }
  /** They were told that the text stands in the document. */
  | { type: "told" }
  /** They took the rejection back. The status does not tell: a list read again
   *  shows a rejection still on its way as pending. */
  | { type: "withdrawn" }
  /** The same, and the answer that came since would have told of the draft. It
   *  has to be said after all if the rejection stays. */
  | { type: "withheld" }
  /** They had this draft in front of them. While it stays open it shows what it
   *  has; one they left may have been stored with the text. */
  | { type: "shown"; draft: DocxDraft };

/** A suggestion the server has a row for, so that a save can name it. */
export type PersistedSuggestion = ReviewSuggestion & { persisted: true };

export const isPersisted = (
  suggestion: ReviewSuggestion,
): suggestion is PersistedSuggestion => suggestion.persisted === true;

export type ReviewSuggestionAcceptance = Pick<
  ReviewSuggestion,
  "status" | "draftApply" | "resumedFromDraft"
>;

/** Whose draft, which no version holds yet, the suggestion was accepted in;
 *  null when in none. */
export const acceptedInDraftOf = ({
  status,
  draftApply,
  resumedFromDraft,
}: ReviewSuggestionAcceptance): "self" | "other" | null => {
  if (status === "accepted-by-other") {
    return "other";
  }
  return status === "accepted" &&
    (draftApply !== undefined || resumedFromDraft === true)
    ? "self"
    : null;
};

/** Accepted in a draft only the server knows about, not by this list. */
const isReadFromDraft = ({ status, resumedFromDraft }: ReviewSuggestion) =>
  status === "accepted-by-other" || resumedFromDraft === true;

/**
 * What a newer read says about a row this list already shows. Local decisions
 * stand; only a row in a draft read from the server moves here. Null when that
 * draft was published: the row is decided and its text is in the document.
 */
const withReadDraft = (
  row: ReviewSuggestion,
  read: ReviewSuggestion | undefined,
): ReviewSuggestion | null => {
  if (isReadFromDraft(row)) {
    return read ?? null;
  }
  return row.status === "pending" && read !== undefined && isReadFromDraft(read)
    ? read
    : row;
};

type ReviewState = {
  /** Per-entity (per-document) sessions, keyed by entity id. */
  sessions: Record<string, ReviewSuggestion[]>;
  /** Per-entity apply mode preference; defaults to tracked-changes. */
  applyMode: Record<string, FolioAIEditApplyMode>;
  /**
   * Per-entity focused suggestion id — the one the review bar's
   * prev/next stepper is currently parked on and the review facet
   * scrolls into view / highlights. Shared so the floating bar and the
   * facet's list can never disagree about which suggestion is
   * "current". `null` (or absent) when nothing is focused yet.
   */
  focusedId: Record<string, string | null>;
  /**
   * Per-entity monotonic counter bumped when the reviewer opens the
   * document-review facet on a document the chat has proposed changes
   * to. The chat input bar subscribes and plays a one-shot glow so the
   * reviewer sees the "From chat" group came from the composer right
   * below — closing the loop between the list and its producer.
   */
  chatInputPulse: Record<string, number>;
  /**
   * Hide accepted / rejected / skipped items from the review facet's
   * list so the reviewer's eye stays on the pending queue. Hidden items
   * still live in the store (revert keeps working) — they're
   * filtered out at render time only. Global preference, applies
   * across all open documents.
   */
  hideAccepted: boolean;
};

type ReviewActions = {
  appendSuggestions: (entityId: string, items: ReviewSuggestion[]) => void;
  /**
   * Adopt server ids for suggestions the background create just
   * persisted. For each suggestion whose current (client) `id` is a key
   * in `refToId`, swap in the mapped server id and mark it `persisted`.
   * The entity's `focusedId` is remapped too if it pointed at a
   * reconciled client id. No-op when the entity/session is absent.
   */
  reconcileServerIds: (
    entityId: string,
    created: { refToId: Record<string, string>; createdAt: Date },
  ) => void;
  /**
   * Merge server-loaded suggestions into the session on reload. Dedups
   * by `id` (only ids not already present are added). Seeds a fresh
   * session when none exists yet.
   */
  hydrateSuggestions: (entityId: string, items: ReviewSuggestion[]) => void;
  updateSuggestion: (
    entityId: string,
    id: string,
    patch: Partial<ReviewSuggestion>,
  ) => void;
  /** Rewrite rows in one step; a row mapped to null leaves the list. */
  replaceSuggestions: (
    entityId: string,
    replace: (row: ReviewSuggestion) => ReviewSuggestion | null,
  ) => void;
  discardOutdated: (entityId: string, ids: readonly string[]) => void;
  setStatusBatch: (
    entityId: string,
    ids: readonly string[],
    status: ReviewSuggestionStatus,
  ) => void;
  setApplyMode: (entityId: string, mode: FolioAIEditApplyMode) => void;
  setFocusedId: (entityId: string, id: string | null) => void;
  resetSession: (entityId: string) => void;
  pulseChatInput: (entityId: string) => void;
  setHideAccepted: (value: boolean) => void;
};

const withoutOutdatedClaims = (
  state: ReviewState,
  entityId: string,
  ids: readonly string[],
) => {
  const session = state.sessions[entityId];
  if (!session) {
    return state;
  }
  const outdated = new Set(ids);
  const remaining = session.filter(
    (row) => row.status !== "applying" || !outdated.has(row.id),
  );
  if (remaining.length === session.length) {
    return state;
  }
  const focus = state.focusedId[entityId];
  return {
    sessions: { ...state.sessions, [entityId]: remaining },
    ...(focus &&
      !remaining.some(({ id }) => id === focus) && {
        focusedId: { ...state.focusedId, [entityId]: null },
      }),
  };
};

const withReplacedRows = (
  state: ReviewState,
  entityId: string,
  replace: (row: ReviewSuggestion) => ReviewSuggestion | null,
) => {
  const existing = state.sessions[entityId];
  if (!existing) {
    return state;
  }
  const next = existing.flatMap((row) => {
    const replaced = replace(row);
    return replaced === null ? [] : [replaced];
  });
  return next.length === existing.length &&
    next.every((row, index) => row === existing[index])
    ? state
    : { sessions: { ...state.sessions, [entityId]: next } };
};

/**
 * Server ids a client entry is about to be renamed INTO. A prior reload may
 * already have hydrated a row under that same server id, so renaming a client
 * entry to it would leave two entries sharing an id. The client entry is the
 * one the user is actively interacting with (live undoHandle / applyMode /
 * status), so it wins and the hydrated duplicate goes. Only when the user
 * decided on the hydrated one and left the client entry open does the
 * hydrated one stand; its id is then not claimed.
 */
const readClaimedServerIds = (
  existing: ReviewSuggestion[],
  refToId: Record<string, string>,
) => {
  const decidedIds = new Set(
    existing.filter(({ status }) => status !== "pending").map(({ id }) => id),
  );
  return new Set(
    existing.flatMap(({ id, status }) => {
      const serverId = refToId[id];
      return serverId === undefined ||
        (status === "pending" && decidedIds.has(serverId))
        ? []
        : [serverId];
    }),
  );
};

export const useReviewStore = create<ReviewState & ReviewActions>()((set) => ({
  sessions: {},
  applyMode: {},
  focusedId: {},
  chatInputPulse: {},
  hideAccepted: false,

  setHideAccepted: (value) => {
    set({ hideAccepted: value });
  },

  pulseChatInput: (entityId) => {
    set((state) => ({
      chatInputPulse: {
        ...state.chatInputPulse,
        [entityId]: (state.chatInputPulse[entityId] ?? 0) + 1,
      },
    }));
  },

  appendSuggestions: (entityId, items) => {
    if (items.length === 0) {
      return;
    }
    set((state) => {
      const existing = state.sessions[entityId];
      if (!existing) {
        return {
          sessions: { ...state.sessions, [entityId]: items },
        };
      }
      const existingIds = new Set(existing.map((s) => s.id));
      const fresh = items.filter((item) => !existingIds.has(item.id));
      if (fresh.length === 0) {
        return state;
      }
      return {
        sessions: {
          ...state.sessions,
          [entityId]: [...existing, ...fresh],
        },
      };
    });
  },

  reconcileServerIds: (entityId, { refToId, createdAt }) => {
    set((state) => {
      const existing = state.sessions[entityId];
      if (!existing) {
        return state;
      }
      const claimedServerIds = readClaimedServerIds(existing, refToId);
      let changed = false;
      const next: ReviewSuggestion[] = [];
      for (const item of existing) {
        const serverId = refToId[item.id];
        if (serverId !== undefined) {
          changed = true;
          if (claimedServerIds.has(serverId)) {
            next.push({ ...item, id: serverId, persisted: true, createdAt });
          }
          continue;
        }
        // A hydrated entry whose id equals a server id a client entry is
        // claiming: drop it so the renamed client entry is the only holder.
        if (claimedServerIds.has(item.id)) {
          changed = true;
          continue;
        }
        next.push(item);
      }
      if (!changed) {
        return state;
      }
      const nextState: Partial<ReviewState> = {
        sessions: { ...state.sessions, [entityId]: next },
      };
      // Keep the stepper parked on the same suggestion after its id
      // changes underneath it.
      const focused = state.focusedId[entityId];
      const remappedFocus =
        focused === null || focused === undefined
          ? undefined
          : refToId[focused];
      if (remappedFocus !== undefined) {
        nextState.focusedId = {
          ...state.focusedId,
          [entityId]: remappedFocus,
        };
      }
      return nextState;
    });
  },

  hydrateSuggestions: (entityId, items) => {
    set((state) => {
      const read = new Map(items.map((item) => [item.id, item]));
      const known = withReplacedRows(state, entityId, (row) =>
        withReadDraft(row, read.get(row.id)),
      );
      const existing = known.sessions[entityId];
      const existingIds = new Set(existing?.map((s) => s.id));
      const fresh = items.filter((item) => !existingIds.has(item.id));
      if (fresh.length === 0) {
        return known;
      }
      return {
        sessions: {
          ...known.sessions,
          [entityId]: existing === undefined ? fresh : [...existing, ...fresh],
        },
      };
    });
  },

  updateSuggestion: (entityId, id, patch) => {
    set((state) => {
      const existing = state.sessions[entityId];
      if (!existing) {
        return state;
      }
      const next: ReviewSuggestion[] = [];
      let changed = false;
      for (const item of existing) {
        if (item.id === id) {
          changed = true;
          next.push({ ...item, ...patch });
        } else {
          next.push(item);
        }
      }
      if (!changed) {
        return state;
      }
      return {
        sessions: { ...state.sessions, [entityId]: next },
      };
    });
  },

  replaceSuggestions: (entityId, replace) => {
    set((state) => withReplacedRows(state, entityId, replace));
  },

  discardOutdated: (entityId, ids) => {
    set((state) => withoutOutdatedClaims(state, entityId, ids));
  },

  setStatusBatch: (entityId, ids, status) => {
    if (ids.length === 0) {
      return;
    }
    set((state) => {
      const existing = state.sessions[entityId];
      if (!existing) {
        return state;
      }
      const idSet = new Set(ids);
      const next: ReviewSuggestion[] = [];
      let changed = false;
      for (const item of existing) {
        if (idSet.has(item.id) && item.status !== status) {
          changed = true;
          next.push({ ...item, status });
        } else {
          next.push(item);
        }
      }
      if (!changed) {
        return state;
      }
      return {
        sessions: { ...state.sessions, [entityId]: next },
      };
    });
  },

  setApplyMode: (entityId, mode) => {
    set((state) => ({
      applyMode: { ...state.applyMode, [entityId]: mode },
    }));
  },

  setFocusedId: (entityId, id) => {
    set((state) => {
      if ((state.focusedId[entityId] ?? null) === id) {
        return state;
      }
      return {
        focusedId: { ...state.focusedId, [entityId]: id },
      };
    });
  },

  resetSession: (entityId) => {
    set((state) => {
      const { [entityId]: _, ...restSessions } = state.sessions;
      const { [entityId]: __, ...restFocused } = state.focusedId;
      return {
        sessions: restSessions,
        focusedId: restFocused,
      };
    });
  },
}));

/**
 * Resolve the live suggestion for an id captured before an await, even if
 * `reconcileServerIds` renamed the row's top-level `id` (client ref -> server
 * id) in the gap. `reconcileServerIds` rewrites only the top-level `id`; the
 * folio op's `pendingOperation.id` keeps the original client ref, so it is a
 * stable handle an in-flight accept/reject can follow to the row's current
 * identity. Returns the row under the captured id when it hasn't been
 * reconciled yet (fast path), else the row whose op ref still matches.
 */
export const findLiveSuggestion = (
  session: readonly ReviewSuggestion[] | undefined,
  capturedId: string,
): ReviewSuggestion | undefined => {
  if (session === undefined) {
    return undefined;
  }
  const direct = session.find((item) => item.id === capturedId);
  if (direct !== undefined) {
    return direct;
  }
  return session.find((item) => item.pendingOperation?.id === capturedId);
};

export const getReviewFocusedId = (
  state: ReviewState,
  entityId: string,
): string | null => state.focusedId[entityId] ?? null;

export const getReviewApplyMode = (
  state: ReviewState,
  entityId: string,
): FolioAIEditApplyMode => state.applyMode[entityId] ?? "tracked-changes";
