import { useState } from "react";

import { isPanic, panic } from "better-result";

import type { TimeEntrySuggestion } from "@stll/api-contract/time-entry-types";

import type { ManualTimeEntryValues } from "@/components/billing/manual-time-entry-form";
import { useMissingRateMessage } from "@/components/billing/use-time-entry-rate";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { useDecideTimeSuggestion } from "@/lib/workspaces/mutations/time-entries";
import { isTimeEntryRateRequired } from "@/lib/workspaces/time-entry-rate-error.logic";

/** A suggested entry and the day it is of, as the person saw them. */
export type SuggestionOfDay = {
  suggestion: TimeEntrySuggestion;
  date: string;
  timezoneId: string;
};

/**
 * Accepts and dismisses suggested entries, each on its own. A decision names
 * its day, so one started before midnight still belongs to the day it showed.
 */
export const useSuggestionDecisions = (workspaceId: string) => {
  const [busy, setBusySuggestions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const decideSuggestion = useDecideTimeSuggestion();

  const missingRateMessage = useMissingRateMessage();
  // Every time write reports its own failure. A row has no form to say that
  // the rate is missing, so that is said here.
  const reportMissingRate = (error: unknown) => {
    if (isTimeEntryRateRequired(error)) {
      notifyUserProblem("expected", missingRateMessage);
      return;
    }
    if (isPanic(error)) {
      panic("The suggestion could not be decided", error);
    }
  };

  // Each in-flight decision stays disabled until its own request settles, so
  // a second click on the same row cannot send a duplicate accept.
  const markBusy = (fingerprint: string) =>
    setBusySuggestions((current) => new Set(current).add(fingerprint));
  const clearBusy = (fingerprint: string) =>
    setBusySuggestions((current) => {
      const next = new Set(current);
      next.delete(fingerprint);
      return next;
    });

  const decide = async (
    { suggestion: { fingerprint }, date, timezoneId }: SuggestionOfDay,
    decision: Parameters<typeof decideSuggestion.mutateAsync>[0]["decision"],
  ) => {
    markBusy(fingerprint);
    await decideSuggestion
      .mutateAsync({ workspaceId, fingerprint, date, timezoneId, decision })
      .finally(() => clearBusy(fingerprint));
  };

  const accept = async (
    target: SuggestionOfDay,
    values: Pick<
      ManualTimeEntryValues,
      "durationMinutes" | "narrative" | "narrativeLanguage" | "billable"
    >,
  ) =>
    await decide(target, {
      type: "accept",
      durationMinutes: values.durationMinutes,
      narrative: values.narrative,
      narrativeLanguage: values.narrativeLanguage,
      // The value the form showed, even when it was the default, so a
      // rate change while the form is open cannot flip it.
      billable: values.billable,
    });

  const dismiss = async (target: SuggestionOfDay) =>
    await decide(target, { type: "dismiss" });

  return {
    accept,
    busy,
    dismiss,
    isPending: decideSuggestion.isPending,
    reportMissingRate,
  };
};
