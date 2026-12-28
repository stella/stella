import type { RefObject } from "react";

import { useQueryClient } from "@tanstack/react-query";
/**
 * useReviewActions — the single owner of accept / reject / revert /
 * batch / navigate behaviour for AI DOCX suggestions.
 *
 * Both the inspector's document-review facet and the floating ReviewBar consume
 * this hook, so the two surfaces resolve a change the exact same way (apply
 * the tracked-change ops, record the outcome on the store, keep
 * `pendingOperation` for a later revert) and can never drift.
 *
 * Every action takes a review change: one suggestion, or a run of chat
 * deletions the reviewer decides as one. A change's members are claimed,
 * applied, rolled back and reverted together; the store and the server keep
 * one row per member.
 */
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { documentAuthorName } from "@stll/api-contract/document-comment";
import { sleep } from "@stll/concurrency/sleep";
import type {
  DocxEditorRef,
  FolioAIEditApplyMode,
  FolioAIEditOperation,
} from "@stll/folio-react";
import { useLatest, useLatestCallback } from "@stll/ui/effects";

import {
  rejectPendingDocxSuggestionsRequest,
  resolveDocxSuggestionRequest,
  revertDocxSuggestionRequest,
} from "@/components/ai-suggestions/docx-suggestion-persistence";
import type {
  ReviewChange,
  ReviewChangeMembers,
} from "@/components/ai-suggestions/review-bar.logic";
import {
  mapReviewChangeMembers,
  reviewChangeStatus,
} from "@/components/ai-suggestions/review-bar.logic";
import {
  applyReviewChange,
  captureReviewEditor,
  readStanding,
  skipEveryMember,
  undoAcceptedMembers,
} from "@/components/ai-suggestions/review-change-apply.logic";
import type {
  ApplyOutcome,
  MemberApplyOutcomes,
} from "@/components/ai-suggestions/review-change-apply.logic";
import {
  draftNoticeOf,
  findShownDraft,
  isLanded,
  reportSettled,
  reportTakenBack,
  settleChangeResolutions,
  settleRefusedSuggestions,
  settleRejection,
  settleSkippedApplies,
  takeBackAccepted,
} from "@/components/ai-suggestions/review-change-resolution.logic";
import type {
  DocxWriteResult,
  MemberResolution,
  SettleChangeResolutionsOptions,
  TakenBack,
} from "@/components/ai-suggestions/review-change-resolution.logic";
import { notifyReviewFeedback } from "@/components/ai-suggestions/review-feedback";
import type { ReviewFeedback } from "@/components/ai-suggestions/review-feedback";
import { findFolioReviewDecoration } from "@/components/ai-suggestions/review-folio-decorations";
import {
  earlierReviewSessionWrites,
  serializeSuggestionWrite,
  trackReviewSessionWrite,
} from "@/components/ai-suggestions/review-session-writes";
import { createStandingRound } from "@/components/ai-suggestions/review-standing-clause.logic";
import {
  findLiveSuggestion,
  getReviewApplyMode,
  isPersisted,
  useReviewStore,
} from "@/components/ai-suggestions/review-store";
import type {
  ReviewSuggestion,
  ReviewSuggestionStatus,
} from "@/components/ai-suggestions/review-store";
import { captureDocxEditor } from "@/components/docx/capture-docx-editor";
import type { DocxEditModeResult } from "@/components/docx/docx-browser-editor.logic";
import {
  asReviewEdit,
  noteDraftApply,
  noteDraftRevert,
  refuseInApply,
} from "@/components/docx/docx-draft-suggestions";
import type { DraftApply } from "@/components/docx/docx-draft-suggestions";
import { notifyEditModeBlocked } from "@/components/docx/docx-edit-mode-notice";
import { useDocxReviewViewGuidance } from "@/components/docx/use-docx-editor-mode";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { getAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";

const EMPTY_SUGGESTIONS: readonly ReviewSuggestion[] = [];
const EMPTY_OPERATIONS: readonly FolioAIEditOperation[] = [];

type ApplyMembersOptions = {
  /** The mode it was first accepted with, when it goes in again. */
  applyMode?: FolioAIEditApplyMode | undefined;
  /** Whether it is a clause that stands in its place already, when the action
   *  has asked for all its changes at once. */
  isStanding?: boolean;
};

export type UseReviewActionsOptions = {
  entityId: string;
  persistence:
    | { type: "local" }
    | { type: "workspace"; workspaceId: string; fileFieldId: string };
  docxEditorRef: RefObject<DocxEditorRef | null>;
  /** Whether the editor currently accepts edit operations. */
  docxEditable: boolean;
  /**
   * Prompt the user to unlock the document. Resolves to the edit-mode
   * outcome, which carries why a request was blocked. Called before an
   * apply while the editor is locked.
   */
  requestDocxEditMode?: (() => Promise<DocxEditModeResult>) | undefined;
};

export type ReviewActions = {
  applyMode: FolioAIEditApplyMode;
  setApplyMode: (mode: FolioAIEditApplyMode) => void;
  /** Apply a pending change as tracked changes (or direct), all or nothing. */
  acceptChange: (change: ReviewChange) => Promise<void>;
  /** Reject a pending change (kept revertible). */
  rejectChange: (change: ReviewChange) => void;
  /** Put an accepted / rejected / skipped change back into the pending queue. */
  revertChange: (change: ReviewChange) => void;
  /** Accept every pending change in `changes`, in order. */
  acceptAll: (changes: readonly ReviewChange[]) => Promise<void>;
  /** Open the reviewer's unfinished draft again; null while it is open. */
  continueDraft: (() => void) | null;
  /** Focus a change and scroll the document to it. */
  navigateTo: (change: ReviewChange) => void;
};

/** One change as the editor just applied it. */
type AppliedChange = {
  outcomes: MemberApplyOutcomes;
  /** Its place in the open edit session; undefined outside one. */
  draftApply: DraftApply | undefined;
};

const isAlreadyThere = ({ outcome }: MemberApplyOutcomes[number]) =>
  outcome.status === "accepted" && outcome.placement === "already-there";

/** The change is gone from the review, or already back in it. */
const revertStands = (result: DocxWriteResult) =>
  result === "synced" || result === "already_open" || result === "not_found";

type PersistChangeOptions = {
  context: "accept" | "reject" | "revert";
  resolutions: readonly MemberResolution[];
  /** Takes the whole change back in the document and the list. */
  rollback: SettleChangeResolutionsOptions["rollback"];
  /** The acceptance in the open edit session, when the change is one. */
  draftApply: DraftApply | undefined;
};

export const useReviewActions = ({
  entityId,
  persistence,
  docxEditorRef,
  docxEditable,
  requestDocxEditMode,
}: UseReviewActionsOptions): ReviewActions => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const applyMode = useReviewStore((state) =>
    getReviewApplyMode(state, entityId),
  );
  const updateSuggestion = useReviewStore((state) => state.updateSuggestion);
  const setApplyModeAction = useReviewStore((state) => state.setApplyMode);
  const setFocusedId = useReviewStore((state) => state.setFocusedId);
  // Author the tracked-change marks as the user (their preferred name
  // from account settings): they are accepting the AI's suggestion AS
  // THEMSELVES, not as "AI".
  const user = useAuthenticatedUser();
  const wordAuthor = documentAuthorName(user);
  const owner = useAsyncOwner(
    JSON.stringify([
      user.activeOrganizationId,
      user.id,
      persistence.type === "workspace" ? persistence.workspaceId : null,
      entityId,
      persistence.type === "workspace" ? persistence.fileFieldId : null,
    ]),
  );
  const latestRef = useLatest(docxEditorRef);
  // Folio renews its imperative handle as editability changes. Compare the
  // registered ref across unlock, and the actual view for editor undo.
  const isCurrent = () =>
    owner.isCurrent() && latestRef.current === docxEditorRef;
  // Persistence and claim cleanup stay bound to the initiating record,
  // even when a later render has supplied a different action target.
  const persistedWorkspaceId = () => {
    if (persistence.type === "local") {
      return panic("A local DOCX suggestion cannot be persisted");
    }
    return persistence.workspaceId;
  };

  const setApplyMode = useLatestCallback((mode: FolioAIEditApplyMode) => {
    setApplyModeAction(entityId, mode);
  });

  const showReviewViewGuidance = useDocxReviewViewGuidance();
  const reviewViewBlocksWrite = useLatestCallback(() => {
    if (docxEditorRef.current?.getReadOnlyReason() !== "review-display-mode") {
      return false;
    }
    showReviewViewGuidance();
    return true;
  });

  const ensureUnlocked = useLatestCallback(async (): Promise<boolean> => {
    if (!requestDocxEditMode) {
      return docxEditable;
    }
    // Asked while unlocked too: a stored draft may still be loading.
    const editMode = await requestDocxEditMode();
    if (!isCurrent()) {
      return false;
    }
    if (editMode.type === "editing") {
      return true;
    }
    // The change stays pending, so the reviewer has to learn why their click
    // did nothing; a silent return reads as a broken button.
    notifyEditModeBlocked(editMode.reason, t);
    return false;
  });

  const readListed = () =>
    useReviewStore.getState().sessions[entityId] ?? EMPTY_SUGGESTIONS;

  const readStandingNow = (changes: readonly ReviewChangeMembers[]) => {
    const editor = docxEditorRef.current;
    return editor === null
      ? new Set<string>()
      : readStanding({ editor, changes, listed: readListed() });
  };

  /** Says so when a clause no longer accepted stands in the document. It stays:
   *  it can be the person's own. Returns whether it said so. */
  const reportStanding = (members: ReviewChangeMembers): boolean => {
    const isStanding = readStandingNow([members]).size > 0;
    if (isStanding) {
      notifyReviewFeedback(["still-there"], { entityId, t });
    }
    return isStanding;
  };

  // Read the CURRENT store row for an id captured before an await. Follows a
  // `reconcileServerIds` rename (client ref -> server id) so an in-flight
  // accept/reject that captured the client ref still finds its row after the
  // background persist lands in the gap.
  const readLive = (capturedId: string): ReviewSuggestion | undefined =>
    findLiveSuggestion(
      useReviewStore.getState().sessions[entityId],
      capturedId,
    );

  // The live rows of a change's members, when every one is in `status`.
  const readLiveMembers = (
    change: ReviewChange,
    status: ReviewSuggestionStatus,
  ): ReviewChangeMembers | null => {
    const live = mapReviewChangeMembers(change.members, (member) =>
      readLive(member.id),
    );
    const [first, ...rest] = live;
    if (first?.status !== status) {
      return null;
    }
    const others = rest.filter(
      (row): row is ReviewSuggestion => row?.status === status,
    );
    return others.length === rest.length ? [first, ...others] : null;
  };

  // Atomically claim a still-pending change from the LIVE store, flipping every
  // member to `claimStatus`. Returns the claimed rows (the caller now owns
  // them) or null when any member was already non-pending — a concurrent
  // double-click, or an Accept-all fired from the other surface, already
  // claimed it. The read-check-set runs synchronously with no await between,
  // so only one caller can win the claim.
  const claimChange = (
    change: ReviewChange,
    claimStatus: ReviewSuggestionStatus,
  ): ReviewChangeMembers | null => {
    const claimed = readLiveMembers(change, "pending");
    if (claimed === null) {
      return null;
    }
    for (const row of claimed) {
      updateSuggestion(entityId, row.id, { status: claimStatus });
    }
    return claimed;
  };

  // Release a claim back to pending, following any reconcile rename that
  // happened while the claim was held. Only rows still holding the claim move,
  // so a member another handler resolved in the meantime keeps its outcome.
  const releaseClaim = (
    members: readonly ReviewSuggestion[],
    claimStatus: ReviewSuggestionStatus,
  ) => {
    for (const member of members) {
      const live = readLive(member.id);
      if (live?.status === claimStatus) {
        updateSuggestion(entityId, live.id, { status: "pending" });
      }
    }
  };

  type RejectStagedSuggestionResult =
    { status: "not-staged" } | { status: "rejected" } | { status: "failed" };

  const rejectStagedSuggestion = (
    item: ReviewSuggestion,
  ): RejectStagedSuggestionResult => {
    const editor = docxEditorRef.current;
    const suggestionId = item.pendingOperation?.id;
    const staged = editor
      ?.getSuggestions()
      .some((suggestion) => suggestion.suggestionId === suggestionId);
    if (!(editor && suggestionId && staged)) {
      return { status: "not-staged" };
    }
    return editor.rejectSuggestion(suggestionId)
      ? { status: "rejected" }
      : { status: "failed" };
  };

  /**
   * Apply a change's operations with the editor. A staged single suggestion
   * is resolved in place: accepting Folio's own suggestion keeps its tracked
   * marks. Anything else goes through one document-operation batch, with any
   * staged member taken out of suggested mode first so the batch does not
   * apply it a second time.
   */
  const applyMembers = (
    members: ReviewChangeMembers,
    {
      applyMode: applyModeOverride,
      isStanding: knownStanding,
    }: ApplyMembersOptions = {},
  ): MemberApplyOutcomes => {
    // Default to the currently selected mode; the revert-recovery path passes
    // the mode the change was originally accepted with so a re-apply can't
    // silently switch tracked-changes ↔ direct.
    const mode = applyModeOverride ?? applyMode;
    const editor = docxEditorRef.current;
    if (!editor) {
      return skipEveryMember(members, mode, "documentNotEditable");
    }
    const isStanding =
      knownStanding ?? readStandingNow([members]).has(members[0].id);
    const [only, ...rest] = members;
    const suggestionId = only.pendingOperation?.id;
    const staged =
      rest.length === 0 && suggestionId !== undefined
        ? editor
            .getSuggestions()
            .find((suggestion) => suggestion.suggestionId === suggestionId)
        : undefined;
    if (
      suggestionId !== undefined &&
      staged !== undefined &&
      mode === "tracked-changes" &&
      staged.appliedAs === "tracked" &&
      only.revisionIds !== null &&
      !isStanding
    ) {
      const accepted = editor.acceptSuggestion(suggestionId, {
        ...(wordAuthor.length > 0 && { author: wordAuthor }),
      });
      const outcome: ApplyOutcome = accepted.accepted
        ? {
            status: "accepted",
            placement: "inserted",
            revisionIds: only.revisionIds,
            undoHandle: null,
            appliedMode: "tracked-changes",
          }
        : {
            status: "skipped",
            revisionIds: null,
            undoHandle: null,
            appliedMode: mode,
            skipReason: "unsupportedBlock",
          };
      return [{ member: only, outcome }];
    }

    for (const member of members) {
      if (rejectStagedSuggestion(member).status === "failed") {
        return skipEveryMember(members, mode, "unsupportedBlock");
      }
    }
    return applyReviewChange({
      editor,
      members,
      isStanding,
      mode,
      author: wordAuthor,
    });
  };

  // Noted at once: the newest undo step is this change's only until the next,
  // and a save that takes the document from here on names its suggestions.
  const applyByReview = (
    ...change: Parameters<typeof applyMembers>
  ): AppliedChange => {
    const outcomes = asReviewEdit(docxEditorRef.current, () =>
      applyMembers(...change),
    );
    const accepted = outcomes.flatMap(({ member, outcome }) =>
      outcome.status === "accepted"
        ? [
            {
              id: member.id,
              persisted: isPersisted(member),
              appliedMode: outcome.appliedMode,
            },
          ]
        : [],
    );
    const placement = outcomes.some(isAlreadyThere)
      ? "already-there"
      : "inserted";
    return {
      outcomes,
      draftApply:
        accepted.length > 0
          ? noteDraftApply(docxEditorRef.current, accepted, placement)
          : undefined,
    };
  };

  const recordOutcomes = ({ outcomes, draftApply }: AppliedChange) => {
    // Keep `pendingOperation` even after a successful accept so a later
    // "Revert" can put the suggestion back into review without losing
    // the original operation spec. The lifecycle's source of truth is
    // `status`, not the presence of `pendingOperation`.
    const readAppliedEditor = captureReviewEditor(docxEditorRef);
    for (const { member, outcome } of outcomes) {
      updateSuggestion(entityId, member.id, {
        status: outcome.status,
        revisionIds: outcome.revisionIds,
        undoHandle: outcome.undoHandle,
        readAppliedEditor:
          outcome.status === "accepted" ? readAppliedEditor : undefined,
        applyMode: outcome.status === "accepted" ? outcome.appliedMode : null,
        draftApply: outcome.status === "accepted" ? draftApply : undefined,
        ...(outcome.skipReason !== undefined && {
          skipReason: outcome.skipReason,
        }),
      });
    }
    return readAppliedEditor;
  };

  // --- Persistence (audit trail) -----------------------------------------
  //
  // Only `persisted` suggestions (a server row exists) hit the server.
  // A server disagreement reconciles local/editor state so the two can never
  // permanently diverge:
  //   - "failed" (transport error): take the decision back and capture
  //     telemetry, so the user can retry against a clean state.
  //   - a refusal (the server left the row as it is and says why): take the
  //     decision back too, then put the row where the reason says it is. Not
  //     an error for telemetry.
  //   - "synced": nothing to do.

  // Per-suggestion serialization queue. A suggestion's server mutations
  // (resolve / revert) must run in submission order: a fast Accept-then-
  // Revert could otherwise send the revert first — it would hit a still-
  // `pending` server row and be answered as already open, while
  // the resolve lands afterward and flips the server row to `accepted`,
  // leaving local pending / server accepted so a reload re-arms the
  // suggestion. Chaining each id's network calls guarantees the revert runs
  // AFTER the accept's resolve completes (server ends accepted, then the
  // revert legitimately flips it back to pending — consistent). Optimistic
  // local state changes stay immediate; only the network calls are ordered.
  const runSerialized = async (
    id: string,
    task: () => Promise<DocxWriteResult>,
  ): Promise<DocxWriteResult> =>
    await serializeSuggestionWrite({
      reviewSessionId: entityId,
      suggestionId: id,
      write: task,
    });

  const captureResolveFailure = (context: PersistChangeOptions["context"]) => {
    getAnalytics().captureError(
      new Error(`DOCX suggestion ${context} failed to persist`),
      {
        fingerprintKey: "useReviewActions.captureResolveFailure:Error",
        scope: { type: "handler", handlerId: `docx-suggestion.${context}` },
      },
    );
  };

  const surfaceBatchResolveToast = useLatestCallback(
    (results: readonly ReviewFeedback[]) =>
      notifyReviewFeedback(results, { entityId, t }),
  );

  /**
   * Write one change's resolution to the server, one request per persisted
   * member, in parallel. A change is one decision, so a member the server did
   * not take rolls the whole change back: locally through `rollback`, and on
   * the server by undoing the members that did sync. Returns every result for
   * the caller's single toast.
   */
  const persistChange = async ({
    context,
    resolutions,
    rollback,
    draftApply,
  }: PersistChangeOptions): Promise<readonly DocxWriteResult[]> => {
    const { results, undone } = await settleChangeResolutions({
      resolutions,
      stands: isLanded,
      rollback,
      settleRefused: (refused) =>
        settleRefusedSuggestions(entityId, refused, draftApply),
      run: async (member, write) => await runSerialized(member.id, write),
    });
    if (results.includes("failed") || undone.includes("failed")) {
      captureResolveFailure(context);
    }
    return reportSettled({ results, undone });
  };

  const revertRequest = (member: ReviewSuggestion) => async () =>
    await revertDocxSuggestionRequest({
      queryClient,
      workspaceId: persistedWorkspaceId(),
      entityId,
      suggestion: member,
    });

  const persistAccepted = async (
    { outcomes, draftApply }: AppliedChange,
    readEditor: ReturnType<typeof captureReviewEditor>,
  ): Promise<readonly DocxWriteResult[]> => {
    const change: { takenBack: TakenBack } = { takenBack: "open-again" };
    const resolutions = outcomes
      .filter(({ member }) => member.persisted === true)
      .map(({ member, outcome }): MemberResolution => ({
        member,
        resolve: async () =>
          await resolveDocxSuggestionRequest({
            queryClient,
            workspaceId: persistedWorkspaceId(),
            entityId,
            suggestionId: member.id,
            status: "accepted",
            appliedMode: outcome.appliedMode,
            draftApply,
          }),
        undo: async () =>
          change.takenBack === "kept-in-draft"
            ? "synced"
            : await revertRequest(member)(),
      }));
    if (resolutions.length === 0) {
      return [];
    }
    const results = await persistChange({
      context: "accept",
      resolutions,
      draftApply,
      rollback: () => {
        const editor = readEditor();
        change.takenBack = takeBackAccepted({
          accepted: outcomes.map(({ member }) => member),
          draftApply,
          undo: () =>
            asReviewEdit(editor, () =>
              undoAcceptedMembers(
                editor,
                outcomes.map(({ outcome }) => outcome),
              ),
            ),
          isShown: editor !== null,
          updateSuggestion: (id, patch) =>
            updateSuggestion(entityId, id, patch),
        });
      },
    });
    return reportTakenBack(change.takenBack, results);
  };

  const finishApplies = async (
    changes: readonly AppliedChange[],
    earlierWrites: Promise<void>,
  ) => {
    const skipped: MemberApplyOutcomes[] = [];
    const persisting: Promise<readonly ReviewFeedback[]>[] = [];
    for (const applied of changes) {
      const { outcomes } = applied;
      if (outcomes.some(({ outcome }) => outcome.status === "skipped")) {
        skipped.push(outcomes);
      } else {
        const readEditor = recordOutcomes(applied);
        persisting.push(persistAccepted(applied, readEditor));
        if (outcomes.some(isAlreadyThere)) {
          persisting.push(Promise.resolve(["already-there"]));
        }
      }
    }
    if (skipped.length > 0) {
      const settlement = settleSkippedApplies({
        entityId,
        skipped,
        earlierWrites,
        rejectPending: async (suggestionIds) => {
          if (persistence.type === "local") {
            return panic("A local DOCX suggestion cannot have a server row");
          }
          const result = await rejectPendingDocxSuggestionsRequest({
            queryClient,
            workspaceId: persistence.workspaceId,
            entityId,
            suggestionIds,
          });
          if (Result.isError(result)) {
            captureResolveFailure("reject");
            return { type: "failed" };
          }
          return { type: "answered", refused: result.value.refused };
        },
      });
      persisting.push(settlement);
    }
    surfaceBatchResolveToast((await Promise.all(persisting)).flat());
  };

  const acceptChange = useLatestCallback(async (change: ReviewChange) => {
    // Claim synchronously from the LIVE store, not the render-time snapshot:
    // a rapid double-click fires two accepts that both captured a "pending"
    // change, so checking the captured status lets both through.
    // `claimChange` reads the current status and flips it to "applying"
    // before any await, so only the first proceeds.
    if (reviewViewBlocksWrite() || claimChange(change, "applying") === null) {
      return;
    }
    const getEditor = captureDocxEditor(docxEditorRef);
    const earlierWrites = earlierReviewSessionWrites(entityId);
    // The claimed rows stay "applying" across the unlock and paint awaits
    // below. Tracking that window makes a session reset wait until the accept
    // lands or releases its claim.
    await trackReviewSessionWrite(
      entityId,
      (async () => {
        const unlocked = await ensureUnlocked();
        if (!unlocked || !isCurrent() || getEditor() === null) {
          // Release the claim so a cancelled unlock leaves the card actionable.
          releaseClaim(change.members, "applying");
          return;
        }
        // Yield to the macrotask queue so the "applying" status can paint before
        // the synchronous editor apply.
        await sleep(0);
        // Re-read the LIVE rows: the background persist can land in the unlock/paint
        // gap and `reconcileServerIds` renames rows (client ref -> server id) and
        // flips `persisted` true. Driving the outcome + the resolve off the
        // captured members would write to stale client ids (a no-op after the
        // rename), stranding rows "applying" while the server stays pending.
        if (!isCurrent() || getEditor() === null) {
          releaseClaim(change.members, "applying");
          return;
        }
        const live = readLiveMembers(change, "applying");
        // The claim or the editable view may have changed during the await.
        if (live === null || reviewViewBlocksWrite()) {
          releaseClaim(live ?? change.members, "applying");
          return;
        }
        const applied = applyByReview(live);
        detached(
          trackReviewSessionWrite(
            entityId,
            finishApplies([applied], earlierWrites),
          ),
          "use-review-actions.persist-accept",
        );
      })(),
    );
  });

  const acceptAll = useLatestCallback(
    async (changes: readonly ReviewChange[]) => {
      // Cheap gate off the LIVE store: only prompt to unlock if something is
      // still pending. The authoritative per-change claim happens in the loop
      // below, after the unlock await.
      if (
        !changes.some((change) => readLiveMembers(change, "pending") !== null)
      ) {
        return;
      }
      if (reviewViewBlocksWrite()) {
        return;
      }
      const getEditor = captureDocxEditor(docxEditorRef);
      if (
        !(await ensureUnlocked()) ||
        !isCurrent() ||
        getEditor() === null ||
        reviewViewBlocksWrite()
      ) {
        return;
      }
      const earlierWrites = earlierReviewSessionWrites(entityId);
      const applied: AppliedChange[] = [];
      const standing = readStandingNow(
        changes.flatMap((change) => {
          const live = readLiveMembers(change, "pending");
          return live === null ? [] : [live];
        }),
      );
      const round = createStandingRound(docxEditorRef.current, standing);
      for (const change of changes) {
        // Claim each change from the LIVE store as we reach it: the captured
        // array is stale after the unlock await (a concurrent Accept-all from
        // the other surface, or a single accept/reject, may have resolved some;
        // the create response may have reconciled ids). Claiming pending ->
        // applying atomically here means an operation is applied at most once
        // even when both surfaces trigger Accept-all before either state update
        // is observed.
        const claimed = claimChange(change, "applying");
        if (claimed === null) {
          continue;
        }
        const [{ id, pendingOperation }] = claimed;
        applied.push(
          applyByReview(
            claimed,
            round.isStillKnown(id, pendingOperation)
              ? { isStanding: standing.has(id) }
              : {},
          ),
        );
        round.noteApplied(
          claimed.flatMap((member) => [
            ...(member.pendingOperation === null
              ? []
              : [member.pendingOperation]),
            ...(member.reviewBatch ?? EMPTY_OPERATIONS),
          ]),
        );
      }
      if (applied.length === 0) {
        return;
      }
      detached(
        trackReviewSessionWrite(
          entityId,
          finishApplies(applied, earlierWrites),
        ),
        "use-review-actions.persist-accept-all",
      );
    },
  );

  const rejectChange = useLatestCallback((change: ReviewChange) => {
    // Claim from the LIVE store, same as accept: a rapid double-click fires two
    // rejects that both captured a "pending" change. Without the claim the
    // second call enqueues a resolve that comes back refused and the rollback
    // flips the shared card back to pending while the server row stays
    // rejected.
    // Rejecting a queued proposal only updates review state. A staged
    // proposal must also be removed from Folio's document.
    const editor = docxEditorRef.current;
    if (editor?.getReadOnlyReason() === "review-display-mode") {
      const staged = new Set(
        editor.getSuggestions().map(({ suggestionId }) => suggestionId),
      );
      if (
        readLiveMembers(change, "pending")?.some(
          ({ pendingOperation }) =>
            pendingOperation !== null && staged.has(pendingOperation.id),
        )
      ) {
        showReviewViewGuidance();
        return;
      }
    }
    const claimed = claimChange(change, "rejected");
    if (claimed === null) {
      return;
    }
    const unstaged = claimed.map((member) => ({
      member,
      rejected: asReviewEdit(editor, () => rejectStagedSuggestion(member)),
    }));
    if (unstaged.some(({ rejected }) => rejected.status === "failed")) {
      // The staging bridge re-stages any member already taken out of
      // suggested mode once it is pending again.
      releaseClaim(claimed, "rejected");
      notifyUserProblem("docx-review", t("errors.actionFailed"));
      return;
    }
    for (const { member, rejected } of unstaged) {
      if (rejected.status === "rejected") {
        updateSuggestion(entityId, member.id, {
          revisionIds: null,
          undoHandle: null,
          applyMode: null,
        });
      }
    }
    const draftNotice = draftNoticeOf({
      isStanding: reportStanding(claimed),
      shownDraft: findShownDraft(entityId, editor),
    });
    // One without a row yet is sent once it has it, and is asked then.
    for (const { id } of claimed) {
      updateSuggestion(entityId, id, { draftNotice });
    }
    // Same reason as accept: don't drop pendingOperation, so the user can
    // revert the rejection and the change goes back to actionable.
    const resolutions = claimed
      .filter((member) => member.persisted === true)
      .map((member): MemberResolution => ({
        member,
        resolve: async () =>
          settleRejection(
            await resolveDocxSuggestionRequest({
              queryClient,
              workspaceId: persistedWorkspaceId(),
              entityId,
              suggestionId: member.id,
              status: "rejected",
              appliedMode: null,
              draftApply: undefined,
            }),
            {
              rejected: { ...member, draftNotice },
              readLive,
              updateSuggestion: (id, patch) =>
                updateSuggestion(entityId, id, patch),
            },
          ),
        undo: revertRequest(member),
      }));
    if (resolutions.length === 0) {
      return;
    }
    detached(
      trackReviewSessionWrite(
        entityId,
        (async () => {
          surfaceBatchResolveToast(
            await persistChange({
              context: "reject",
              resolutions,
              draftApply: undefined,
              // A draft opened meanwhile can hold its text, and shows it
              // accepted.
              rollback: () => releaseClaim(claimed, "rejected"),
            }),
          );
        })(),
      ),
      "use-review-actions.persist-reject",
    );
  });

  const revertChange = useLatestCallback((change: ReviewChange) => {
    const status = reviewChangeStatus(change);
    // Restoring a rejected or skipped proposal can stage it back into Folio.
    if (
      status === "pending" ||
      status === "applying" ||
      reviewViewBlocksWrite()
    ) {
      return;
    }
    const { members } = change;
    // Snapshot the pre-revert resolution so a persist failure can put the
    // change back exactly where it was (server stays terminal, so the editor
    // must too).
    const previous = members.map((member) => ({
      member,
      status: member.status,
      revisionIds: member.revisionIds,
      undoHandle: member.undoHandle,
      applyMode: member.applyMode,
    }));
    const readEditor = captureReviewEditor(docxEditorRef);
    if (status === "accepted") {
      const editor = readEditor();
      if (
        members.some(
          (member) =>
            member.readAppliedEditor !== undefined &&
            member.readAppliedEditor() !== editor,
        ) ||
        !asReviewEdit(editor, () => undoAcceptedMembers(editor, members))
      ) {
        notifyUserProblem("docx-review", t("errors.actionFailed"));
        return;
      }
      reportStanding(members);
    }
    const drafted = members.some(({ draftApply }) => draftApply !== undefined);
    noteDraftRevert(members.map(({ draftApply }) => draftApply));
    // Keep every member claimed through compensation. A second decision
    // must not race a partial revert and then be overwritten by its rollback.
    const persists = members.some((member) => member.persisted === true);
    for (const member of members) {
      updateSuggestion(entityId, member.id, {
        status: persists ? "applying" : "pending",
        revisionIds: null,
        undoHandle: null,
        readAppliedEditor: undefined,
        applyMode: null,
        draftApply: undefined,
        draftNotice: { type: "withdrawn" },
        skipReason: undefined,
      });
    }

    const resolutions = previous
      .filter(({ member }) => member.persisted === true)
      .map(
        ({
          member,
          status: previousStatus,
          applyMode: previousMode,
        }): MemberResolution => ({
          member,
          resolve: revertRequest(member),
          undo: async () => {
            const draftApply = readLive(member.id)?.draftApply;
            if (
              previousStatus === "rejected" ||
              // Without its text in the draft again it stays open.
              (previousStatus === "accepted" &&
                (!drafted || draftApply !== undefined))
            ) {
              return await resolveDocxSuggestionRequest({
                queryClient,
                workspaceId: persistedWorkspaceId(),
                entityId,
                suggestionId: member.id,
                status: previousStatus,
                appliedMode:
                  previousStatus === "accepted"
                    ? (previousMode ?? "tracked-changes")
                    : null,
                draftApply,
              });
            }
            return "synced";
          },
        }),
      );
    if (resolutions.length === 0) {
      return;
    }
    detached(
      trackReviewSessionWrite(
        entityId,
        (async () => {
          // Compensate every successful server write even if the original
          // view is gone and the local editor transaction cannot be replayed.
          const editorUndo = { hasPutBack: false };
          const { results, undone } = await settleChangeResolutions({
            resolutions,
            stands: revertStands,
            run: async (member, write) => await runSerialized(member.id, write),
            settleRefused: (refused) => {
              if (!editorUndo.hasPutBack) {
                settleRefusedSuggestions(entityId, refused);
              }
            },
            rollback: () => {
              const live = readLiveMembers(change, "applying");
              if (live === null) {
                editorUndo.hasPutBack =
                  readLiveMembers(change, "accepted") !== null;
                return;
              }
              if (status === "accepted" && readEditor() !== null) {
                const applied = applyByReview(live, {
                  applyMode: members[0].applyMode ?? undefined,
                });
                const { outcomes, draftApply } = applied;
                if (
                  outcomes.every(({ outcome }) => outcome.status === "accepted")
                ) {
                  recordOutcomes(applied);
                  // One accepted before this draft was opened still is.
                  if (!drafted && draftApply !== undefined) {
                    refuseInApply(
                      new Set(outcomes.map(({ member }) => member.id)),
                      draftApply,
                    );
                  }
                  return;
                }
              }
              if (drafted) {
                releaseClaim(members, "applying");
                return;
              }
              // Match a server-loaded resolution when the view is gone.
              // The old undo handle was consumed by the local revert.
              for (const entry of previous) {
                updateSuggestion(entityId, entry.member.id, {
                  status: entry.status,
                  revisionIds: status === "accepted" ? null : entry.revisionIds,
                  undoHandle: status === "accepted" ? null : entry.undoHandle,
                  applyMode: entry.applyMode,
                });
              }
            },
          });
          // The change is accepted again, so there is nothing left to say.
          if (editorUndo.hasPutBack) {
            return;
          }
          if (results.every(revertStands)) {
            releaseClaim(members, "applying");
            return;
          }
          if (results.includes("failed") || undone.includes("failed")) {
            captureResolveFailure("revert");
          }
          surfaceBatchResolveToast(reportSettled({ results, undone }));
          // The rejection stays, and what its own answer said was not shown.
          if (
            readLiveMembers(change, "rejected")?.some(
              ({ draftNotice }) => draftNotice?.type === "withheld",
            )
          ) {
            surfaceBatchResolveToast(["maybe-in-draft"]);
          }
        })(),
      ),
      "use-review-actions.persist-revert",
    );
  });

  const navigateTo = useLatestCallback((change: ReviewChange) => {
    const [item] = change.members;
    setFocusedId(entityId, item.id);
    const suggestionId = item.pendingOperation?.id;
    if (
      suggestionId !== undefined &&
      docxEditorRef.current?.scrollToSuggestion(suggestionId) === true
    ) {
      return;
    }
    // Pending items don't have revision ids yet (nothing applied), so
    // scroll by the snapshot blockId. Once accepted in tracked-changes
    // mode the revision-ids path snaps to the exact insertion/deletion
    // marks instead.
    if (item.revisionIds !== null) {
      docxEditorRef.current?.scrollToAIEditOperation(item.revisionIds);
      return;
    }
    const pagedEditor = docxEditorRef.current?.getEditorRef();
    const view = pagedEditor?.getView();
    if (pagedEditor && view) {
      const decoration = findFolioReviewDecoration(item, view.state.doc);
      if (decoration !== null) {
        pagedEditor.setSelection(decoration.range.from);
        pagedEditor.scrollToPosition(decoration.range.from);
        return;
      }
    }
    docxEditorRef.current?.scrollToBlock(
      item.blockId,
      item.snapshot ?? undefined,
    );
  });

  return {
    applyMode,
    setApplyMode,
    acceptChange,
    rejectChange,
    revertChange,
    acceptAll,
    continueDraft:
      docxEditable || requestDocxEditMode === undefined
        ? null
        : () => {
            detached(ensureUnlocked(), "use-review-actions.continue-draft");
          },
    navigateTo,
  };
};
