/**
 * Writing a review change's decision to the server, one row per member, and
 * taking the whole change back when the server refuses part of it.
 */

import { panic } from "better-result";

import type {
  DocxSuggestionRefusal,
  RefusedSuggestion,
  revertDocxSuggestionRequest,
} from "@/components/ai-suggestions/docx-suggestion-persistence";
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
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import {
  noteDraftRevert,
  removeDraftSuggestions,
} from "@/components/docx/docx-draft-suggestions";

/** What a suggestion write reports; a revert can also meet the pending cap. */
export type DocxWriteResult = Awaited<
  ReturnType<typeof revertDocxSuggestionRequest>
>;

const isRefusal = (result: DocxWriteResult): result is DocxSuggestionRefusal =>
  result !== "synced" && result !== "failed" && result !== "pending-limit";

export type MemberResolution = {
  member: ReviewSuggestion;
  resolve: () => Promise<DocxWriteResult>;
  /** Puts the server row back to where it was before `resolve`. */
  undo: () => Promise<DocxWriteResult>;
};

export type SettledChange = {
  results: readonly DocxWriteResult[];
  /** The members the server left as they are, and why. */
  refused: readonly RefusedSuggestion[];
  /** Results of undoing the members that had synced before the rollback. */
  undone: readonly DocxWriteResult[];
};

type SettleChangeResolutionsOptions = {
  resolutions: readonly MemberResolution[];
  /** Whether a result leaves the change standing; any other rolls it back. */
  stands: (result: DocxWriteResult) => boolean;
  /** Restore the whole change locally. */
  rollback: () => void;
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
  if (results.every(stands)) {
    return { results, refused, undone: [] };
  }
  rollback();
  const undone = await Promise.all(
    settled
      .filter(({ result }) => result === "synced")
      .map(
        async ({ resolution }) => await run(resolution.member, resolution.undo),
      ),
  );
  return { results, refused, undone };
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
 * decision that can only be refused again.
 */
export const settleRefusedSuggestions = (
  entityId: string,
  refused: readonly RefusedSuggestion[],
) => {
  if (refused.length === 0) {
    return;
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
  rows: readonly ReplayRow[];
  resolve: (row: ReplayRow) => Promise<DocxWriteResult>;
  revert: (row: ReviewSuggestion) => Promise<DocxWriteResult>;
  readLive: (id: string) => ReviewSuggestion | undefined;
  updateSuggestion: (id: string, patch: Partial<ReviewSuggestion>) => void;
  /** Runs one server write for a row, after that row's earlier writes. */
  run: SettleChangeResolutionsOptions["run"];
};

/**
 * Write resolutions the reviewer made before their rows existed on the server.
 *
 * Settled per apply transaction, the way the review actions settle a change:
 * a failed member takes its whole accept batch back, since the batch's undo
 * handle cannot undo one member alone. A refused row stands elsewhere, and
 * rolling back over it would not bring the server and the editor closer, so
 * only a failed write rolls back. The live rows are read at rollback time so
 * the undo reverses what actually landed.
 */
export const replayResolvedSuggestions = async ({
  rows,
  resolve,
  revert,
  readLive,
  updateSuggestion,
  run,
}: ReplayResolvedSuggestionsOptions): Promise<readonly DocxWriteResult[]> => {
  const settled = await Promise.all(
    groupByApplyTransaction(rows).map(
      async (group) =>
        await settleChangeResolutions({
          resolutions: group.map((row) => ({
            member: row,
            resolve: async () => await resolve(row),
            undo: async () => await revert(row),
          })),
          stands: (result) => result === "synced" || isRefusal(result),
          run,
          rollback: () => {
            const live = group.flatMap((row) => {
              const current = readLive(row.id);
              return current === undefined ? [] : [current];
            });
            const accepted = live.filter((row) => row.status === "accepted");
            const isUndone = undoAcceptedMembers(
              accepted.at(0)?.readAppliedEditor?.() ?? null,
              accepted,
            );
            if (isUndone) {
              noteDraftRevert(accepted.map(({ draftApply }) => draftApply));
            }
            for (const row of accepted) {
              updateSuggestion(row.id, {
                status: "pending",
                revisionIds: null,
                undoHandle: null,
                readAppliedEditor: undefined,
                applyMode: null,
                draftApply: undefined,
              });
            }
            removeDraftSuggestions(accepted.map(({ id }) => id));
            for (const row of live) {
              if (row.status === "rejected") {
                updateSuggestion(row.id, { status: "pending" });
              }
            }
          },
        }),
    ),
  );
  return settled.flatMap(({ results, undone }) => results.concat(undone));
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
