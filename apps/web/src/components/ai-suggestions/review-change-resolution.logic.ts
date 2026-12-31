/**
 * Writing a review change's decision to the server, one row per member, and
 * taking the whole change back when the server refuses part of it.
 */

import { panic } from "better-result";

import type { revertDocxSuggestionRequest } from "@/components/ai-suggestions/docx-suggestion-persistence";
import {
  isOutdatedApply,
  undoAcceptedMembers,
} from "@/components/ai-suggestions/review-change-apply.logic";
import type { MemberApplyOutcomes } from "@/components/ai-suggestions/review-change-apply.logic";
import {
  findLiveSuggestion,
  REVIEW_SUGGESTION_ORIGIN,
  useReviewStore,
} from "@/components/ai-suggestions/review-store";
import type {
  DraftNotice,
  ReviewSuggestion,
} from "@/components/ai-suggestions/review-store";
import {
  findOpenDraft,
  isDraftOpen,
  noteDraftRevert,
  refuseInApply,
} from "@/components/docx/docx-draft-suggestions";
import type {
  DocxDraft,
  DraftApply,
} from "@/components/docx/docx-draft-suggestions";
import type {
  DocxSuggestionRefusal,
  RefusedSuggestion,
} from "@/lib/workspaces/queries/docx-suggestion-answers.logic";

/** What a suggestion write reports; a revert can also meet the pending cap. */
export type DocxWriteResult = Awaited<
  ReturnType<typeof revertDocxSuggestionRequest>
>;

/** The server took the decision. */
export const isLanded = (
  result: DocxWriteResult,
): result is "synced" | "maybe-in-draft" =>
  result === "synced" || result === "maybe-in-draft";

const isRefusal = (result: DocxWriteResult): result is DocxSuggestionRefusal =>
  !isLanded(result) && result !== "failed" && result !== "pending-limit";

/** The person's own unfinished draft, when the document open here is it. */
export const findShownDraft = (entityId: string, editor: object | null) =>
  editor === null ? null : findOpenDraft(entityId);

type DraftNoticeOfOptions = {
  /** They were told that the text stands in the document. */
  isStanding: boolean;
  shownDraft: DocxDraft | null;
};

/** What a rejection made now leaves to be said of the draft. */
export const draftNoticeOf = ({
  isStanding,
  shownDraft,
}: DraftNoticeOfOptions): DraftNotice => {
  if (isStanding) {
    return { type: "told" };
  }
  return shownDraft === null
    ? { type: "due" }
    : { type: "shown", draft: shownDraft };
};

const isDraftNoticeDue = (notice: DraftNotice): boolean => {
  switch (notice.type) {
    case "due":
      return true;
    case "told":
    case "withdrawn":
    case "withheld":
      return false;
    case "shown":
      return !isDraftOpen(notice.draft);
    default:
      notice satisfies never;
      return panic(`Unhandled draft notice: ${String(notice)}`);
  }
};

/** One click is told at most once what became of its text; `notice` is what is
 *  left to be said when the answer arrives. */
export const settleDraftNotice = <TResult extends DocxWriteResult>(
  result: TResult,
  notice: DraftNotice | undefined,
) =>
  result === "maybe-in-draft" &&
  notice !== undefined &&
  !isDraftNoticeDue(notice)
    ? "synced"
    : result;

type SettleRejectionOptions = {
  /** The row as it was rejected. */
  rejected: ReviewSuggestion;
  readLive: (id: string) => ReviewSuggestion | undefined;
  updateSuggestion: (id: string, patch: Partial<ReviewSuggestion>) => void;
};

/** What a rejection came to, once it is answered. */
export const settleRejection = <TResult extends DocxWriteResult>(
  result: TResult,
  { rejected, readLive, updateSuggestion }: SettleRejectionOptions,
) => {
  const live = readLive(rejected.id);
  // A list read again while the rejection was on its way shows it as open.
  if (
    isLanded(result) &&
    live?.status === "pending" &&
    live.draftNotice === undefined
  ) {
    updateSuggestion(live.id, { status: "rejected" });
  }
  if (
    live?.draftNotice?.type === "withdrawn" &&
    settleDraftNotice(result, rejected.draftNotice) === "maybe-in-draft"
  ) {
    updateSuggestion(live.id, { draftNotice: { type: "withheld" } });
  }
  return settleDraftNotice(result, live?.draftNotice ?? rejected.draftNotice);
};

export type MemberResolution = {
  member: ReviewSuggestion;
  resolve: () => Promise<DocxWriteResult>;
  /** Puts the server row back to where it was before `resolve`. */
  undo: () => Promise<DocxWriteResult>;
};

export type SettledChange = {
  results: readonly DocxWriteResult[];
  /** Results of undoing the members that had synced before the rollback. */
  undone: readonly DocxWriteResult[];
};

/** What a settled change has to tell: an undo only when it did not land. */
export const reportSettled = ({
  results,
  undone,
}: SettledChange): readonly DocxWriteResult[] => [
  ...results,
  ...undone.filter(
    (result) => result === "failed" || result === "pending-limit",
  ),
];

export type SettleChangeResolutionsOptions = {
  resolutions: readonly MemberResolution[];
  /** Whether a result leaves the change standing; any other rolls it back. */
  stands: (result: DocxWriteResult) => boolean;
  /** Takes the whole change back in the document and the list. */
  rollback: () => void;
  /** Places the members the server left as they are. Follows a rollback at
   *  once, so that no undo or redo comes between the two. */
  settleRefused: (refused: readonly RefusedSuggestion[]) => void;
  /** Runs one server write for a member. */
  run: (
    member: ReviewSuggestion,
    write: () => Promise<DocxWriteResult>,
  ) => Promise<DocxWriteResult>;
};

/**
 * Resolve every member in parallel. A change is one decision, so a member
 * whose result does not stand rolls the whole change back, and members already
 * synced are undone on the server.
 */
export const settleChangeResolutions = async ({
  resolutions,
  stands,
  rollback,
  settleRefused,
  run,
}: SettleChangeResolutionsOptions): Promise<SettledChange> => {
  const settled = await Promise.all(
    resolutions.map(async (resolution) => ({
      resolution,
      result: await run(resolution.member, resolution.resolve),
    })),
  );
  const results = settled.map(({ result }) => result);
  const refused = settled.flatMap(({ resolution, result }) =>
    isRefusal(result) ? [{ id: resolution.member.id, reason: result }] : [],
  );
  const isStanding = results.every(stands);
  if (!isStanding) {
    rollback();
  }
  settleRefused(refused);
  if (isStanding) {
    return { results, undone: [] };
  }
  const undone = await Promise.all(
    settled
      .filter(({ result }) => isLanded(result))
      .map(
        async ({ resolution }) => await run(resolution.member, resolution.undo),
      ),
  );
  // A rejection taken back has no text left to tell of.
  return {
    results: results.map((result) =>
      result === "maybe-in-draft" ? "synced" : result,
    ),
    undone,
  };
};

/** Where an acceptance the server did not confirm ends up. */
export type TakenBack = "open-again" | "kept-in-draft";

/** Whether a row still shows this very acceptance. The same suggestion can be
 *  accepted again meanwhile, in the editor that replaced this one. */
const showsApply = (id: string, draftApply: DraftApply | undefined) => {
  if (draftApply === undefined) {
    return true;
  }
  const row = findLiveSuggestion(
    useReviewStore.getState().sessions[draftApply.draft.entityId],
    id,
  );
  return (
    row?.draftApply === draftApply ||
    (row?.status === "accepted" &&
      row.draftApply === undefined &&
      row.publishedApply === draftApply)
  );
};

type TakeBackAcceptedOptions = {
  accepted: readonly ReviewSuggestion[];
  draftApply: DraftApply | undefined;
  /** Takes the text out of the document; false when it no longer can, or when
   *  the text is gone already. */
  undo: () => boolean;
  /** Whether the view the change was accepted in still shows it. */
  isShown: boolean;
  updateSuggestion: (id: string, patch: Partial<ReviewSuggestion>) => void;
};

/**
 * Takes an accepted change back that the server did not confirm. Its
 * suggestions are open again, unless the open draft has the say by now: the
 * person has undone the change, or has worked on from it, so that its text
 * stays and the next save names it. A tracked change they rejected or accepted
 * in the document itself cannot be taken out either; the editor does not say
 * which it was, so it stays accepted, as after a confirmed acceptance.
 */
export const takeBackAccepted = ({
  accepted,
  draftApply,
  undo,
  isShown,
  updateSuggestion,
}: TakeBackAcceptedOptions): TakenBack => {
  if (draftApply !== undefined && draftApply.takenOut !== null) {
    return "kept-in-draft";
  }
  // Text that stood there before the acceptance stays there without it.
  if (draftApply?.placement !== "already-there" && undo()) {
    noteDraftRevert([draftApply]);
  } else if (
    isShown &&
    draftApply !== undefined &&
    isDraftOpen(draftApply.draft)
  ) {
    return "kept-in-draft";
  }
  for (const { id } of accepted) {
    if (showsApply(id, draftApply)) {
      updateSuggestion(id, {
        status: "pending",
        revisionIds: null,
        undoHandle: null,
        readAppliedEditor: undefined,
        applyMode: null,
        draftApply: undefined,
        publishedApply: undefined,
      });
    }
  }
  return "open-again";
};

/** The next save decides a change left to the draft: nothing failed yet. */
export const reportTakenBack = (
  takenBack: TakenBack,
  results: readonly DocxWriteResult[],
) =>
  takenBack === "kept-in-draft"
    ? results.filter((result) => result !== "failed")
    : results;

/** Whether a refusal says that the suggestion has its place elsewhere. An open
 *  one has not, and the end of a session says nothing about it. */
const isElsewhere = (reason: DocxSuggestionRefusal): boolean => {
  switch (reason) {
    case "applied_by_other":
    case "held_in_draft":
    case "decided":
    case "not_found":
      return true;
    case "already_open":
    case "session_ended":
      return false;
    default:
      reason satisfies never;
      return panic(`Unhandled suggestion refusal: ${String(reason)}`);
  }
};

/** Where a refused row belongs instead; null when it is open to no one. */
const placeRefused = (
  row: ReviewSuggestion,
  reason: DocxSuggestionRefusal,
): ReviewSuggestion | null => {
  const read = {
    ...row,
    revisionIds: null,
    undoHandle: null,
    readAppliedEditor: undefined,
    draftApply: undefined,
    publishedApply: undefined,
    resumedFromDraft: undefined,
  };
  switch (reason) {
    case "applied_by_other":
      return { ...read, status: "accepted-by-other" };
    case "held_in_draft":
      return { ...read, status: "accepted", resumedFromDraft: true };
    case "decided":
    case "not_found":
      return null;
    case "already_open":
    case "session_ended":
      return row;
    default:
      reason satisfies never;
      return panic(`Unhandled suggestion refusal: ${String(reason)}`);
  }
};

/**
 * Move refused rows to where the server has them, so no card keeps offering a
 * decision that can only be refused again, and no save of the draft they were
 * accepted in names them.
 */
export const settleRefusedSuggestions = (
  entityId: string,
  refused: readonly RefusedSuggestion[],
  draftApply?: DraftApply,
) => {
  if (refused.length === 0) {
    return;
  }
  if (draftApply !== undefined) {
    refuseInApply(
      new Set(
        refused.flatMap(({ id, reason }) => (isElsewhere(reason) ? [id] : [])),
      ),
      draftApply,
    );
  }
  const reasons = new Map(refused.map(({ id, reason }) => [id, reason]));
  useReviewStore.getState().replaceSuggestions(entityId, (row) => {
    const reason = reasons.get(row.id);
    return reason === undefined ? row : placeRefused(row, reason);
  });
};

export type ReplayRow = ReviewSuggestion & {
  status: "accepted" | "rejected";
};

/**
 * The rows each apply transaction resolved. An accept batch stamps one undo
 * handle on every member; a row without one was resolved on its own.
 */
const groupByApplyTransaction = (
  rows: readonly ReplayRow[],
): readonly ReplayRow[][] => {
  const groups: ReplayRow[][] = [];
  const groupByHandle = new Map<string, ReplayRow[]>();
  for (const row of rows) {
    const handleId = row.status === "accepted" ? row.undoHandle?.id : undefined;
    const group =
      handleId === undefined ? undefined : groupByHandle.get(handleId);
    if (group !== undefined) {
      group.push(row);
      continue;
    }
    const fresh = [row];
    groups.push(fresh);
    if (handleId !== undefined) {
      groupByHandle.set(handleId, fresh);
    }
  }
  return groups;
};

type ReplayResolvedSuggestionsOptions = {
  entityId: string;
  rows: readonly ReplayRow[];
  resolve: (row: ReplayRow) => Promise<DocxWriteResult>;
  revert: (row: ReviewSuggestion) => Promise<DocxWriteResult>;
  readLive: (id: string) => ReviewSuggestion | undefined;
  updateSuggestion: (id: string, patch: Partial<ReviewSuggestion>) => void;
  /** Runs one server write for a row, after that row's earlier writes. */
  run: SettleChangeResolutionsOptions["run"];
};

type ReplayedResolutions = {
  /** What every write came to. */
  results: readonly DocxWriteResult[];
  /** The part to tell the person: a change left to the draft has not failed,
   *  and one whose session has ended stands until its next save. */
  reported: readonly DocxWriteResult[];
};

/**
 * Write resolutions the reviewer made before their rows existed on the server.
 *
 * Settled per apply transaction, the way the review actions settle a change:
 * a failed member takes its whole accept batch back, since the batch's undo
 * handle cannot undo one member alone. A refused row stands elsewhere, and
 * rolling back over it would not bring the server and the editor closer, so it
 * moves to where the server has it, and only a failed write rolls back. The
 * live rows are read at rollback time so the undo reverses what actually landed.
 */
export const replayResolvedSuggestions = async ({
  entityId,
  rows,
  resolve,
  revert,
  readLive,
  updateSuggestion,
  run,
}: ReplayResolvedSuggestionsOptions): Promise<ReplayedResolutions> => {
  const settled = await Promise.all(
    groupByApplyTransaction(rows).map(async (group) => {
      const change: { takenBack: TakenBack } = { takenBack: "open-again" };
      const draftApply = group.at(0)?.draftApply;
      const { results, undone } = await settleChangeResolutions({
        resolutions: group.map((row) => ({
          member: row,
          resolve: async () => {
            const result = await resolve(row);
            return row.status === "rejected"
              ? settleRejection(result, {
                  rejected: row,
                  readLive,
                  updateSuggestion,
                })
              : result;
          },
          undo: async () =>
            change.takenBack === "kept-in-draft" ? "synced" : await revert(row),
        })),
        stands: (result) => isLanded(result) || isRefusal(result),
        run,
        settleRefused: (refused) =>
          settleRefusedSuggestions(entityId, refused, draftApply),
        rollback: () => {
          const live = group.flatMap((row) => {
            const current = readLive(row.id);
            return current === undefined ? [] : [current];
          });
          // A new chat thread clears the list, not the draft: the text still
          // stands in the document, and stays there.
          const isListed = live.length > 0;
          // One accepted once more meanwhile stands by that later apply.
          const accepted = (isListed ? live : group).filter(
            (row) =>
              row.status === "accepted" &&
              (row.draftApply === undefined || row.draftApply === draftApply),
          );
          const editor = accepted.at(0)?.readAppliedEditor?.() ?? null;
          change.takenBack = takeBackAccepted({
            accepted,
            draftApply,
            undo: () =>
              isListed &&
              accepted.length > 0 &&
              undoAcceptedMembers(editor, accepted),
            isShown: editor !== null,
            updateSuggestion,
          });
          for (const row of group) {
            if (
              row.status === "rejected" &&
              readLive(row.id)?.status === "rejected"
            ) {
              updateSuggestion(row.id, { status: "pending" });
            }
          }
        },
      });
      const all = results.concat(undone);
      return {
        results: all,
        reported: reportTakenBack(
          change.takenBack,
          reportSettled({ results, undone }),
        ).filter((result) => result !== "session_ended"),
      };
    }),
  );
  return {
    results: settled.flatMap(({ results }) => results),
    reported: settled.flatMap(({ reported }) => reported),
  };
};

type SettleSkippedAppliesOptions = {
  entityId: string;
  skipped: readonly MemberApplyOutcomes[];
  earlierWrites: Promise<void>;
  rejectPending: (
    suggestionIds: readonly string[],
  ) => Promise<
    | { type: "answered"; refused: readonly RefusedSuggestion[] }
    | { type: "failed" }
  >;
};

export type SkippedApplyFeedback =
  "outdated" | "not-applied" | "failed" | DocxSuggestionRefusal;

export const settleSkippedApplies = async ({
  entityId,
  skipped,
  earlierWrites,
  rejectPending,
}: SettleSkippedAppliesOptions): Promise<readonly SkippedApplyFeedback[]> => {
  const outdated: string[] = [];
  const retry: string[] = [];
  for (const { member, outcome } of skipped.flat()) {
    // Rejecting a review finding also records a review decision. Only a
    // standalone chat proposal can expire without that explicit decision.
    if (
      member.origin === REVIEW_SUGGESTION_ORIGIN.chat &&
      isOutdatedApply(outcome)
    ) {
      outdated.push(member.id);
    } else {
      retry.push(member.id);
    }
  }
  useReviewStore.getState().setStatusBatch(entityId, retry, "pending");
  if (outdated.length === 0) {
    return ["not-applied"];
  }

  // Keep the claim while a create can still rename a local row. Dropping
  // it sooner would leave a pending suggestion to reappear on reload.
  await earlierWrites;
  const store = useReviewStore.getState();
  const liveIds: string[] = [];
  const persistedIds: string[] = [];
  for (const id of outdated) {
    const row = findLiveSuggestion(store.sessions[entityId], id);
    if (row?.status === "applying") {
      liveIds.push(row.id);
      if (row.persisted) {
        persistedIds.push(row.id);
      }
    }
  }
  const answer =
    persistedIds.length === 0
      ? ({ type: "answered", refused: [] } as const)
      : await rejectPending(persistedIds);
  if (answer.type === "failed") {
    const latest = useReviewStore.getState();
    const claimed = liveIds.flatMap((id) => {
      const row = findLiveSuggestion(latest.sessions[entityId], id);
      return row?.status === "applying" ? [row.id] : [];
    });
    latest.setStatusBatch(entityId, claimed, "pending");
    return ["failed"];
  }
  const { refused } = answer;
  const refusedIds = new Set(refused.map(({ id }) => id));
  const discarded = liveIds.filter((id) => !refusedIds.has(id));
  store.discardOutdated(entityId, discarded);
  // Released before it is placed: a refused row must not stay claimed.
  store.setStatusBatch(entityId, [...refusedIds], "pending");
  settleRefusedSuggestions(entityId, refused);
  return [
    ...(discarded.length > 0 ? (["outdated"] as const) : []),
    ...refused.map(({ reason }) => reason),
  ];
};
