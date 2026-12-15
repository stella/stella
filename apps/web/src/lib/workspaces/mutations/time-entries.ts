import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";

import { getCoreTranslator } from "@/i18n/translator";
import { useAnalytics } from "@/lib/analytics/provider";
import { APIError } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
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
  updateTimeEntry,
} from "@/lib/workspaces/time-entries-api";

// A review decision changes the matters' time and what they can invoice, and
// every approver's queue. A batch the API refused entirely changed nothing.
const refreshReviewedTime = async (
  queryClient: QueryClient,
  workspaceIds: readonly string[],
  batch: { results: readonly { status: string }[] },
) => {
  if (batch.results.every(({ status }) => status === "refused")) {
    return;
  }
  await Promise.all([
    ...[...new Set(workspaceIds)].flatMap((workspaceId) => [
      queryClient.invalidateQueries({
        queryKey: timeEntriesKeys.all(workspaceId),
      }),
      queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      }),
    ]),
    queryClient.invalidateQueries({ queryKey: timeApprovalsKeys.root }),
    // A reviewed entry can be the reviewer's own, shown in their week.
    queryClient.invalidateQueries({ queryKey: myTimeEntriesKeys.root() }),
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
  return useMutation({
    mutationFn: async ({
      ids,
    }: {
      /** The matters the entries belong to, whose time and invoices refresh. */
      workspaceIds: readonly string[];
      ids: readonly string[];
    }) => await approveTimeEntries(ids),
    onSuccess: async (batch, { workspaceIds }) => {
      await refreshReviewedTime(queryClient, workspaceIds, batch);
    },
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
  return useMutation({
    mutationFn: async ({
      ids,
      comment,
    }: {
      /** The matters the entries belong to, whose time and invoices refresh. */
      workspaceIds: readonly string[];
      ids: readonly string[];
      comment: string;
    }) => await returnTimeEntries({ ids, comment }),
    onSuccess: async (batch, { workspaceIds }) => {
      await refreshReviewedTime(queryClient, workspaceIds, batch);
    },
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

export const useUpdateTimeEntry = () => {
  const analytics = useAnalytics();

  return useResourceMutation({
    resource: { mutation: "updateTimeEntry" },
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
