import { useState } from "react";

import {
  type QueryKey,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";
import { changedTimeEntryValues } from "@/components/billing/manual-time-entry.logic";
import { isTimeEntryRateRequired } from "@/components/billing/time-entry-rate-error.logic";
import { useMissingRateMessage } from "@/components/billing/use-time-entry-rate";
import { quickEntryRefusalKey } from "@/components/quick-entry.logic";
import type {
  MySuggestion,
  MySuggestionMatter,
  MyTimeEntry,
} from "@/features/my-week/my-week-day";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import {
  queryResultWithExpectedRefusal,
  readQueryResult,
} from "@/lib/errors/query-result";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { allInvoicesQueryRoot } from "@/lib/resource-query-roots.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  useCreateTimeEntry,
  useDecideTimeSuggestion,
  useUpdateTimeEntry,
} from "@/lib/workspaces/mutations/time-entries";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";
import { myTimeEntriesKeys } from "@/lib/workspaces/queries/my-time-entries";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";

export type SuggestionTarget = {
  matter: MySuggestionMatter["matter"];
  date: string;
  suggestion: MySuggestion;
};

export type SubmitWeekRequest = {
  startDate: string;
  endDate: string;
  /** Approve in the same step what the person is the approver of. */
  approve: boolean;
};

type AcceptValues = Pick<
  ManualTimeEntryValues,
  "durationMinutes" | "narrative" | "narrativeLanguage" | "billable"
>;

/**
 * The week's writes: decide a suggestion in its own matter, or edit a draft.
 * Each refreshes the person's week (entries, totals and suggestions) once it
 * lands, and a suggestion stays disabled until its own decision settles.
 */
export const useMyWeekActions = ({
  organizationId,
  timezoneId,
  editedEntryId,
}: {
  organizationId: string;
  /** The entry open for editing; its saves keep their order. */
  editedEntryId: string | null;
  timezoneId: string;
}) => {
  const t = useTranslations();
  const missingRateMessage = useMissingRateMessage();
  const queryClient = useQueryClient();
  const decideSuggestion = useDecideTimeSuggestion();
  const updateEntry = useUpdateTimeEntry(editedEntryId);
  const createMutation = useCreateTimeEntry();
  const [busyFingerprints, setBusyFingerprints] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Registered time writes refresh the source matter and the signed-in
  // person's week. Reconcile only the additional readers owned by this action.
  const reconcileWrite = async <T>(
    run: () => Promise<T>,
    readers: readonly QueryKey[],
    /** Readers the write already refreshes, only waited for here. */
    refreshing: readonly QueryKey[] = [],
  ) => {
    const outcome = await queryResultWithExpectedRefusal({
      run,
      isExpectedRefusal: isUnconfirmedWriteError,
    });
    await Promise.all([
      ...readers.map(
        async (queryKey) => await queryClient.invalidateQueries({ queryKey }),
      ),
      ...refreshing.map(
        async (queryKey) =>
          await queryClient.invalidateQueries(
            { queryKey },
            { cancelRefetch: false },
          ),
      ),
    ]);
    return readQueryResult(outcome);
  };

  const saveSubmission = resourceMutation({
    mutation: "submitTimeEntries",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (body: SubmitWeekRequest) =>
      await invokeCapability(
        "time-entries.me.submissions.create",
        async (request) =>
          unwrapApiResponse(
            await api["time-entries"].me.submissions.post(body, request),
          ),
      ),
  });
  const submitWeek = useMutation({
    // A week spans matters, so every matter's own time and invoice readers
    // are refreshed beside the person's and the approvers'.
    mutationFn: async (body: SubmitWeekRequest) =>
      await reconcileWrite(
        async () => await saveSubmission(body),
        [timeEntriesKeys.root(), allInvoicesQueryRoot()],
        [myTimeEntriesKeys.all(organizationId)],
      ),
  });

  const decide = async (
    { matter, date, suggestion }: SuggestionTarget,
    decision: Parameters<typeof decideSuggestion.mutateAsync>[0]["decision"],
  ) => {
    const { fingerprint } = suggestion;
    setBusyFingerprints((current) => new Set(current).add(fingerprint));
    const settle = () =>
      setBusyFingerprints((current) => {
        const next = new Set(current);
        next.delete(fingerprint);
        return next;
      });
    // The row stays busy until the decision and the week refresh settle.
    await decideSuggestion
      .mutateAsync({
        workspaceId: matter.id,
        fingerprint,
        date,
        timezoneId,
        decision,
      })
      .finally(settle);
  };

  const accept = async (target: SuggestionTarget, values: AcceptValues) =>
    await decide(target, {
      type: "accept",
      durationMinutes: values.durationMinutes,
      narrative: values.narrative,
      narrativeLanguage: values.narrativeLanguage,
      // The value the person saw, even the default, so a rate change in the
      // meantime cannot flip it.
      billable: values.billable,
    });

  const dismiss = async (target: SuggestionTarget) =>
    await decide(target, { type: "dismiss" });

  /** Saves a draft's edits; with another matter, moves it there too. */
  const editEntry = async (
    entry: MyTimeEntry,
    values: ManualTimeEntryValues,
    moveTo?: string,
  ) => {
    const from = entry.workspaceId;
    if (from === null) {
      return;
    }
    const to = moveTo === undefined || moveTo === from ? null : moveTo;
    const changed = changedTimeEntryValues(entry, values);
    if (to === null && Object.keys(changed).length === 0) {
      return;
    }
    await reconcileWrite(
      async () =>
        await updateEntry.mutateAsync({
          workspaceId: from,
          id: entry.id,
          timezoneId,
          ...changed,
          ...(to === null ? {} : { moveTo: to }),
        }),
      to === null
        ? []
        : [
            timeEntriesKeys.all(to),
            invoicesKeys.all(from),
            invoicesKeys.all(to),
          ],
    );
  };

  const createEntry = async (
    workspaceId: string,
    values: ManualTimeEntryValues,
  ) => {
    await reconcileWrite(
      async () =>
        await createMutation.mutateAsync({
          workspaceId,
          timezoneId,
          ...values,
        }),
      [invoicesKeys.all(workspaceId)],
    );
  };

  const reportFailure = (error: unknown) => {
    if (isTimeEntryRateRequired(error)) {
      notifyUserProblem("expected", missingRateMessage);
      return;
    }
    notifyUserError(error, t(quickEntryRefusalKey(error)));
  };

  /** Runs a write from a row and tells the person when it fails. */
  const fromRow = async (write: Promise<void>) => {
    await write.catch(reportFailure);
  };

  return {
    busyFingerprints,
    pending:
      decideSuggestion.isPending ||
      updateEntry.isPending ||
      createMutation.isPending,
    submitWeek: submitWeek.mutateAsync,
    submitting: submitWeek.isPending,
    accept,
    dismiss,
    editEntry,
    createEntry,
    fromRow,
    reportFailure,
  };
};
