import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { APIError, isUnconfirmedWriteError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import type { NonEmptyPatch } from "@/lib/mutation-command";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";
import { timeApprovalsKeys } from "@/lib/workspaces/queries/time-approvals";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";
import {
  approveTimeEntries,
  createTimeEntry,
  decideTimeSuggestion,
  deleteTimeEntry,
  returnTimeEntries,
  updateTimeEntry,
} from "@/lib/workspaces/time-entries-api";

/** The selection determines both the write and the readers affected by it. */
export type TimeEntryReviewTarget = { id: string; workspaceId: string | null };
type ReviewSelection = { targets: readonly TimeEntryReviewTarget[] };
type ReviewBatch = Awaited<
  ReturnType<typeof approveTimeEntries | typeof returnTimeEntries>
>;

const refreshReviewedTime =
  (queryClient: QueryClient) =>
  async (
    batch: ReviewBatch | undefined,
    error: unknown,
    { targets }: ReviewSelection,
  ) => {
    // A lost response leaves the whole selection uncertain. A complete refusal
    // changes neither the queue nor the matters' invoiceable time.
    if (
      batch === undefined
        ? !isUnconfirmedWriteError(error)
        : batch.results.every(({ status }) => status === "refused")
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
      await approveTimeEntries(targets.map(({ id }) => id)),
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
      await returnTimeEntries({ ids: targets.map(({ id }) => id), comment }),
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
  const analytics = useAnalytics();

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
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateTimeEntry:failure",
        scope: { type: "handler", handlerId: "useCreateTimeEntry:failure" },
      });
      if (APIError.is(error) && error.code === TIME_ENTRY_RATE_REQUIRED_CODE) {
        return;
      }
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type UpdateTimeEntryVars = {
  workspaceId: string;
  id: string;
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
  const analytics = useAnalytics();

  return useResourceMutation({
    resource: { mutation: "updateTimeEntry" },
    scope: { id: `time-entry:${editedId ?? "none"}` },
    mutationFn: async ({ workspaceId, ...body }: UpdateTimeEntryVars) => {
      const { id, workItemId, moveTo, ...restBody } = body;
      await updateTimeEntry(workspaceId, {
        ...restBody,
        id,
        ...(workItemId !== undefined && { workItemId }),
        ...(moveTo !== undefined && { moveToWorkspaceId: moveTo }),
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateTimeEntry:failure",
        scope: { type: "handler", handlerId: "useUpdateTimeEntry:failure" },
      });
      if (APIError.is(error) && error.code === TIME_ENTRY_RATE_REQUIRED_CODE) {
        return;
      }
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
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
  const analytics = useAnalytics();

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
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDecideTimeSuggestion:failure",
        scope: {
          type: "handler",
          handlerId: "useDecideTimeSuggestion:failure",
        },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};

type DeleteTimeEntryVars = {
  workspaceId: string;
  id: string;
};

export const useDeleteTimeEntry = () => {
  const analytics = useAnalytics();

  return useResourceMutation({
    resource: { mutation: "deleteTimeEntry" },
    mutationFn: async ({ workspaceId, id }: DeleteTimeEntryVars) => {
      await deleteTimeEntry(workspaceId, id);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useDeleteTimeEntry:failure",
        scope: { type: "handler", handlerId: "useDeleteTimeEntry:failure" },
      });
      notifyUserError(error, getCoreTranslator()("errors.actionFailed"));
    },
  });
};
