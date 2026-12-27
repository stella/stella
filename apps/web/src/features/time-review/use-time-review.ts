import { useState } from "react";

import { useTranslations } from "use-intl";

import { TIME_ENTRIES_APPROVAL_BATCH_MAX } from "@stll/api-contract/limits";
import type {
  TimeApprovalRefusal,
  TimeReturnRefusal,
} from "@stll/api-contract/time-entries";

import {
  isOutdated,
  type ReturnDraft,
} from "@/features/time-review/return-draft.logic";
import {
  EVERY_ENTRY,
  isChosen,
  isChosenBefore,
  type ReviewChoice,
  targetsOf,
  withChecked,
  withoutSettled,
} from "@/features/time-review/review-choice.logic";
import type { TimeReviewRowData } from "@/features/time-review/time-approvals.logic";
import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import {
  type TimeEntryReviewTarget,
  useApproveTimeEntries,
  useReturnTimeEntries,
} from "@/lib/workspaces/mutations/time-entries";

const REFUSAL_KEYS = {
  not_found: "billing.approval.refusals.notFound",
  not_approver: "billing.approval.refusals.notApprover",
  not_submitted: "billing.approval.refusals.notSubmitted",
  wrong_status: "billing.approval.refusals.wrongStatus",
  running_timer: "billing.approval.refusals.runningTimer",
  unpriced: "billing.approval.refusals.unpriced",
  time_period_locked: "billing.globalTimer.periodLocked",
  invalid_entry: "billing.approval.refusals.invalidEntry",
  version_conflict: "billing.approval.refusals.changed",
} as const satisfies Record<TimeApprovalRefusal, TranslationKey>;

// A return reports only these, in its own words.
const RETURN_REFUSAL_KEYS = {
  not_found: "billing.approval.returnRefusals.notFound",
  not_approver: "billing.approval.returnRefusals.notApprover",
  not_submitted: "billing.approval.returnRefusals.notSubmitted",
  wrong_status: "billing.approval.returnRefusals.wrongStatus",
  running_timer: "billing.approval.returnRefusals.runningTimer",
  time_period_locked: "billing.approval.returnRefusals.timePeriodLocked",
  invalid_entry: "billing.approval.returnRefusals.invalidEntry",
  version_conflict: "billing.approval.returnRefusals.changed",
} as const satisfies Record<TimeReturnRefusal, TranslationKey>;

const isRefusal = (code: string | undefined): code is TimeApprovalRefusal =>
  code !== undefined && Object.hasOwn(REFUSAL_KEYS, code);

/**
 * The rows with a request in flight. Each row action awaits its own request
 * and settles only its own rows, so concurrent actions never drop an outcome.
 */
export const usePendingRows = () => {
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const track = async (ids: readonly string[], request: Promise<void>) => {
    setPending((current) => new Set([...current, ...ids]));
    const settle = () =>
      setPending((current) => {
        const next = new Set(current);
        for (const id of ids) {
          next.delete(id);
        }
        return next;
      });
    await request.finally(settle);
  };
  return { has: (id: string) => pending.has(id), track };
};

/** Per-item errors, shown next to the entry they are about. */
export const useItemErrors = () => {
  const t = useTranslations();
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const failed = t("common.changeNotSaved");
  return {
    errors,
    refusalText: (reason: TimeApprovalRefusal) => t(REFUSAL_KEYS[reason]),
    returnRefusalText: (reason: TimeReturnRefusal) =>
      t(RETURN_REFUSAL_KEYS[reason]),
    errorText: (error: unknown) =>
      APIError.is(error) && isRefusal(error.code)
        ? t(REFUSAL_KEYS[error.code])
        : userErrorFromThrown(error, failed),
    /** Replaces the errors of `ids` with `next`, keeping everyone else's. */
    show: (ids: readonly string[], next: Readonly<Record<string, string>>) =>
      setErrors((current) => ({
        ...Object.fromEntries(
          Object.entries(current).filter(([id]) => !ids.includes(id)),
        ),
        ...next,
      })),
  };
};

/** A review call's answer: one outcome per entry, refused ones with why. */
type ReviewBatch<TRefusal extends string> = {
  results: readonly (
    | { id: string; status: "refused"; reason: TRefusal }
    | { id: string; status: "approved" | "returned" }
  )[];
};

/**
 * The returns being written, by entry. They live above the rows: an entry
 * that changes may move to another part of the page, and what was typed goes
 * with it.
 */
const useReturnDrafts = () => {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, ReturnDraft>>(
    new Map(),
  );
  const update = (id: string, next: (draft: ReturnDraft) => ReturnDraft) =>
    setDrafts((current) => {
      const draft = current.get(id);
      return draft === undefined
        ? current
        : new Map(current).set(id, next(draft));
    });
  const drop = (ids: ReadonlySet<string>) =>
    setDrafts(
      (current) => new Map([...current].filter(([id]) => !ids.has(id))),
    );
  return {
    of: (id: string) => drafts.get(id),
    /** Begins a return of the entry as shown; one begun already stays. */
    begin: (row: TimeReviewRowData) =>
      setDrafts((current) =>
        current.has(row.id)
          ? current
          : new Map(current).set(row.id, {
              about: row,
              comment: "",
              sent: null,
            }),
      ),
    write: (id: string, comment: string) =>
      update(id, (draft) => ({ ...draft, comment })),
    markSent: (row: TimeReviewRowData) =>
      update(row.id, (draft) => ({ ...draft, sent: row })),
    cancel: (id: string) => drop(new Set([id])),
    drop,
  };
};

type ListSelection = {
  /** Whose choice the action settles. */
  list: string;
  targets: readonly TimeEntryReviewTarget[];
};

/**
 * Approving and returning time, shared by the matter's approval view and the
 * approver's page: per-row pending state, per-row refusals, bounded batches
 * for both decisions, and the choice each list acts on.
 */
export const useTimeReview = () => {
  const itemErrors = useItemErrors();
  const pending = usePendingRows();
  const {
    drop: dropReturns,
    markSent: markReturnSent,
    ...returns
  } = useReturnDrafts();
  const approve = useApproveTimeEntries();
  const returnEntries = useReturnTimeEntries();
  const t = useTranslations();
  /** What is chosen in each list; a list without one means all of it. */
  const [choices, setChoices] = useState<ReadonlyMap<string, ReviewChoice>>(
    new Map(),
  );

  const choose = (
    list: string,
    next: (current: ReviewChoice) => ReviewChoice,
  ) =>
    setChoices((current) =>
      new Map(current).set(list, next(current.get(list) ?? EVERY_ENTRY)),
    );

  /** Shows each entry's refusal, or the failure on all of them. */
  const settle = async <TRefusal extends string>(
    { list, targets }: ListSelection,
    request: Promise<ReviewBatch<TRefusal>>,
    refusalText: (reason: TRefusal) => string,
  ) => {
    const ids = targets.map(({ id }) => id);
    const outcome = await request
      .then((batch) => ({ type: "answered" as const, batch }))
      .catch((error: unknown) => ({ type: "failed" as const, error }));
    if (outcome.type === "failed") {
      itemErrors.show(
        ids,
        Object.fromEntries(
          ids.map((id) => [id, itemErrors.errorText(outcome.error)]),
        ),
      );
      return;
    }
    itemErrors.show(
      ids,
      Object.fromEntries(
        outcome.batch.results.flatMap((result) =>
          result.status === "refused"
            ? [[result.id, refusalText(result.reason)]]
            : [],
        ),
      ),
    );
    // What was refused stays checked beside its reason, so the next press on
    // the main button still acts on this choice and never on the whole list.
    const done = new Set(
      outcome.batch.results.flatMap(({ id, status }) =>
        status === "refused" ? [] : [id],
      ),
    );
    dropReturns(done);
    const settled = targets.filter(({ id }) => done.has(id));
    choose(list, (current) => withoutSettled(current, settled));
  };

  // The API takes a bounded batch; a larger selection goes out in batches,
  // each settling its own entries. One request per batch.
  const inBatches = <TRefusal extends string>(
    { list, targets }: ListSelection,
    send: (
      batch: readonly TimeEntryReviewTarget[],
    ) => Promise<ReviewBatch<TRefusal>>,
    refusalText: (reason: TRefusal) => string,
  ) => {
    const requests: Promise<void>[] = [];
    for (
      let start = 0;
      start < targets.length;
      start += TIME_ENTRIES_APPROVAL_BATCH_MAX
    ) {
      const batch = targets
        .slice(start, start + TIME_ENTRIES_APPROVAL_BATCH_MAX)
        .map(({ id, updatedAt, workspaceId }) => ({
          id,
          updatedAt,
          workspaceId,
        }));
      const ids = batch.map(({ id }) => id);
      requests.push(
        pending.track(
          ids,
          settle({ list, targets: batch }, send(batch), refusalText),
        ),
      );
    }
    return requests;
  };

  const actionsOn = (list: string) => ({
    isPending: pending.has,
    approve: (targets: readonly TimeEntryReviewTarget[]) => {
      const requests = inBatches(
        { list, targets },
        async (batch) =>
          await approve.mutateAsync({
            targets: batch,
          }),
        itemErrors.refusalText,
      );
      for (const request of requests) {
        detached(request, "time-review.approve");
      }
    },
    /** Returns the entries to their owners with one reason. */
    returnToDraft: (
      targets: readonly TimeEntryReviewTarget[],
      comment: string,
    ) => {
      const requests = inBatches(
        { list, targets },
        async (batch) =>
          await returnEntries.mutateAsync({
            targets: batch,
            comment: comment.trim(),
          }),
        itemErrors.returnRefusalText,
      );
      for (const request of requests) {
        detached(request, "time-review.return");
      }
    },
  });

  return {
    /** The review of one list, whose main button acts on its own choice. */
    of: (list: string, rows: readonly TimeEntryReviewTarget[]) => {
      const choice = choices.get(list) ?? EVERY_ENTRY;
      const chosen =
        choice.type === "all"
          ? rows.map(({ id }) => id)
          : [...choice.versions.keys()];
      const actions = actionsOn(list);
      return {
        ...actions,
        choice,
        returns: {
          ...returns,
          /** An entry being returned is no longer one checked for the list. */
          begin: (row: TimeReviewRowData) => {
            choose(list, (current) =>
              withChecked(current, { entry: row, value: false, rows }),
            );
            returns.begin(row);
          },
          cancel: (id: string) => {
            itemErrors.show([id], {});
            returns.cancel(id);
          },
          /**
           * Returns the version in front of the person, beside what it was
           * when the reason was begun. The API refuses any later one.
           */
          send: (row: TimeReviewRowData, comment: string) => {
            markReturnSent(row);
            actions.returnToDraft([row], comment);
          },
        },
        /**
         * What the list's main button acts on. An entry whose return is being
         * written has its own decision, and what was typed for it stays.
         */
        targetsIn: (shown: readonly TimeEntryReviewTarget[]) =>
          targetsOf(
            choice,
            shown.filter(({ id }) => returns.of(id) === undefined),
          ),
        /**
         * Until the list is read again after an action on what is chosen, also
         * once those rows have left it: what the button acts on is changing.
         */
        isChoicePending: chosen.some(pending.has),
        clear: () => choose(list, () => EVERY_ENTRY),
        isChecked: (row: TimeEntryReviewTarget) => isChosen(choice, row),
        setChecked: (entry: TimeEntryReviewTarget, value: boolean) => {
          itemErrors.show([entry.id], {});
          choose(list, (current) =>
            withChecked(current, { entry, value, rows }),
          );
        },
        /**
         * What to say beside the entry: why the last action refused it, or
         * that it changed after it was checked, which unchecked it. A return
         * being written says itself that the entry changed.
         */
        noteOf: (row: TimeEntryReviewTarget) => {
          const draft = returns.of(row.id);
          if (draft !== undefined && isOutdated(draft, row)) {
            // Its refusal is about the version sent, not one after it.
            return draft.sent?.updatedAt === row.updatedAt
              ? itemErrors.errors[row.id]
              : undefined;
          }
          return (
            itemErrors.errors[row.id] ??
            (isChosenBefore(choice, row) && !pending.has(row.id)
              ? t("billing.quickEntry.changed")
              : undefined)
          );
        },
      };
    },
  };
};

export type TimeReviews = ReturnType<typeof useTimeReview>;

export type TimeReview = ReturnType<TimeReviews["of"]>;
