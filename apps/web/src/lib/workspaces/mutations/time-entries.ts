import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { TimeApprovalRefusal } from "@stll/api-contract/time-entries";

import { quickEntryRefusalKey } from "@/components/quick-entry.logic";
import { getCoreTranslator } from "@/i18n/translator";
import type { ExceptionFingerprintKey } from "@/lib/analytics/exception-fingerprint";
import { useAnalytics } from "@/lib/analytics/provider";
import {
  isRecordChanged,
  isUnconfirmedWriteError,
  isVersionConflict,
} from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";
import { myTimeEntriesKeys } from "@/lib/workspaces/queries/my-time-entries";
import { timeApprovalsKeys } from "@/lib/workspaces/queries/time-approvals";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";
import {
  approveTimeEntries,
  createTimeEntry,
  decideTimeSuggestion,
  deleteTimeEntry,
  returnTimeEntries,
  type SeenTimeEntry,
  updateTimeEntry,
} from "@/lib/workspaces/time-entries-api";
import { isTimeEntryRateRequired } from "@/lib/workspaces/time-entry-rate-error.logic";

/** The selection determines both the write and the readers affected by it. */
export type TimeEntryReviewTarget = SeenTimeEntry & {
  workspaceId: string | null;
};
type ReviewSelection = { targets: readonly TimeEntryReviewTarget[] };
type ReviewBatch = Awaited<
  ReturnType<typeof approveTimeEntries | typeof returnTimeEntries>
>;

/** Refusals that say the row on screen is not what is stored any more. */
const STALE_ROW_REFUSALS: ReadonlySet<TimeApprovalRefusal> = new Set([
  "not_found",
  "not_submitted",
  "wrong_status",
  "version_conflict",
]);

const refreshReviewedTime =
  (queryClient: QueryClient) =>
  async (
    batch: ReviewBatch | undefined,
    error: unknown,
    { targets }: ReviewSelection,
  ) => {
    // A lost response leaves the whole selection uncertain. A complete refusal
    // changes neither the queue nor the matters' invoiceable time, unless it
    // says that what the person saw is out of date.
    if (
      batch === undefined
        ? !isUnconfirmedWriteError(error)
        : batch.results.every(
            (result) =>
              result.status === "refused" &&
              !STALE_ROW_REFUSALS.has(result.reason),
          )
    ) {
      return;
    }
    const workspaceIds = targets.flatMap(({ workspaceId }) =>
      workspaceId === null ? [] : [workspaceId],
    );
    // The resource mutation refreshes the approval queue and the reviewer's
    // own week; a selection also spans matters, each with its own lists. The
    // rows stay pending until both are read back.
    await Promise.all([
      ...[...new Set(workspaceIds)].flatMap((workspaceId) => [
        queryClient.invalidateQueries({
          queryKey: timeEntriesKeys.all(workspaceId),
        }),
        queryClient.invalidateQueries({
          queryKey: invoicesKeys.all(workspaceId),
        }),
      ]),
      queryClient.invalidateQueries(
        { queryKey: timeApprovalsKeys.root },
        { cancelRefetch: false },
      ),
    ]);
  };

/**
 * Approves a selection in one call. The API answers per entry, so a refusal
 * (no rate, locked month, missing description) comes back as a result, not
 * as a failed request.
 */
export const useApproveTimeEntries = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const approve = resourceMutation({
    mutation: "approveTimeEntries",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ targets }: ReviewSelection) =>
      await approveTimeEntries(targets),
  });
  return useMutation({
    mutationFn: async (selection: ReviewSelection) => await approve(selection),
    onSettled: refreshReviewedTime(queryClient),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useApproveTimeEntries:failure",
        scope: { type: "handler", handlerId: "useApproveTimeEntries:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

/**
 * Returns a selection to draft with one comment in one call. Like approval,
 * a refusal comes back per entry, not as a failed request.
 */
export const useReturnTimeEntries = () => {
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const returnToDraft = resourceMutation({
    mutation: "returnTimeEntries",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      targets,
      comment,
    }: ReviewSelection & { comment: string }) =>
      await returnTimeEntries({ entries: targets, comment }),
  });
  return useMutation({
    mutationFn: async (selection: ReviewSelection & { comment: string }) =>
      await returnToDraft(selection),
    onSettled: refreshReviewedTime(queryClient),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useReturnTimeEntries:failure",
        scope: { type: "handler", handlerId: "useReturnTimeEntries:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

const refreshTimeEntryLists = async (
  queryClient: QueryClient,
  workspaceId: string,
) => {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: timeEntriesKeys.all(workspaceId),
    }),
    queryClient.invalidateQueries({ queryKey: myTimeEntriesKeys.root() }),
    queryClient.invalidateQueries({ queryKey: timeApprovalsKeys.root }),
  ]);
};

/**
 * The one report of a failed time write, in the words of its refusal; a caller
 * adds no notice of its own. Only a missing rate is left to the caller, whose
 * form or row says what this person can do about it.
 */
const useTimeWriteFailure = (
  fingerprintKey: ExceptionFingerprintKey,
  isChanged = isVersionConflict,
) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  return async (
    error: unknown,
    { workspaceId }: { workspaceId: string },
  ): Promise<void> => {
    if (isChanged(error)) {
      notifyUserProblem("expected", t("billing.quickEntry.changed"));
      // The caller stays pending until the entry is read again.
      await refreshTimeEntryLists(queryClient, workspaceId);
      return;
    }
    analytics.captureError(error, {
      fingerprintKey,
      scope: { type: "handler", handlerId: fingerprintKey },
    });
    if (!isTimeEntryRateRequired(error)) {
      notifyUserError(error, t(quickEntryRefusalKey(error)));
    }
  };
};

type CreateTimeEntryVars = {
  workspaceId: string;
  workItemId?: string | null;
  dateWorked: string;
  timezoneId: string;
  durationMinutes: number;
  narrative: string;
  narrativeLanguage?: string | null;
  billable?: boolean;
  taskCode?: string | null;
  activityCode?: string | null;
};

export const useCreateTimeEntry = () => {
  const queryClient = useQueryClient();
  const reportFailure = useTimeWriteFailure("useCreateTimeEntry:failure");

  const create = resourceMutation({
    mutation: "createTimeEntry",
    queryClient,
    mutationFn: async (
      { workspaceId, workItemId, ...body }: CreateTimeEntryVars,
      replayRequest: IdempotentRequest,
    ) => {
      await createTimeEntry(
        workspaceId,
        { ...body, ...(workItemId && { workItemId }) },
        replayRequest,
      );
    },
  });
  return useIdempotentMutation({
    mutationFn: async (variables: CreateTimeEntryVars, replayRequest) =>
      await create(variables, replayRequest),
    onError: reportFailure,
  });
};

type UpdateTimeEntryVars = {
  workspaceId: string;
  /** The entry as the person saw it when they started to change it. */
  seen: SeenTimeEntry;
  /** Another matter a draft moves to; the API re-prices it there. */
  moveTo?: string;
} & NonEmptyPatch<{
  dateWorked: string;
  timezoneId: string;
  durationMinutes: number;
  narrative: string;
  narrativeLanguage: string | null;
  invoiceNarrative: string | null;
  billable: boolean;
  noCharge: boolean;
  workItemId: string | null;
  taskCode: string | null;
  activityCode: string | null;
}>;

/**
 * Saves of one entry reach the server in the order they were made. The id is
 * null while no entry is open, when nothing can be saved.
 */
export const useUpdateTimeEntry = (editedId: string | null) => {
  const reportFailure = useTimeWriteFailure(
    "useUpdateTimeEntry:failure",
    isRecordChanged,
  );

  return useResourceMutation({
    resource: { mutation: "updateTimeEntry" },
    scope: { id: `time-entry:${editedId ?? "none"}` },
    mutationFn: async ({ workspaceId, ...body }: UpdateTimeEntryVars) => {
      const { seen, workItemId, moveTo, ...restBody } = body;
      await updateTimeEntry(workspaceId, {
        ...restBody,
        id: seen.id,
        expectedUpdatedAt: seen.updatedAt,
        ...(workItemId !== undefined && { workItemId }),
        ...(moveTo !== undefined && { moveToWorkspaceId: moveTo }),
      });
    },
    onError: reportFailure,
  });
};

type TimeSuggestionDecision =
  | {
      type: "accept";
      durationMinutes: number;
      narrative: string;
      narrativeLanguage?: string | null;
      billable?: boolean;
    }
  | { type: "dismiss" };

type DecideTimeSuggestionVars = {
  workspaceId: string;
  fingerprint: string;
  date: string;
  timezoneId: string;
  decision: TimeSuggestionDecision;
};

export const useDecideTimeSuggestion = () => {
  const queryClient = useQueryClient();
  const reportFailure = useTimeWriteFailure("useDecideTimeSuggestion:failure");

  const decide = resourceMutation({
    mutation: "decideTimeSuggestion",
    queryClient,
    mutationFn: async (
      { workspaceId, ...body }: DecideTimeSuggestionVars,
      replayRequest: IdempotentRequest,
    ) => {
      await decideTimeSuggestion(workspaceId, body, replayRequest);
    },
  });
  return useIdempotentMutation({
    mutationFn: async (variables: DecideTimeSuggestionVars, replayRequest) =>
      await decide(variables, replayRequest),
    onError: reportFailure,
  });
};

type DeleteTimeEntryVars = {
  workspaceId: string;
  seen: SeenTimeEntry;
};

export const useDeleteTimeEntry = () => {
  const reportFailure = useTimeWriteFailure("useDeleteTimeEntry:failure");

  return useResourceMutation({
    resource: { mutation: "deleteTimeEntry" },
    mutationFn: async ({ workspaceId, seen }: DeleteTimeEntryVars) => {
      await deleteTimeEntry(workspaceId, seen);
    },
    onError: reportFailure,
  });
};
