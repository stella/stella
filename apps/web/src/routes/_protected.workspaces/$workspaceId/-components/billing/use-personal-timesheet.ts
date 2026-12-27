import { useState } from "react";

import { useQuery } from "@tanstack/react-query";

import { Temporal } from "@stll/time";

import { isInMonth } from "@/components/billing/month.logic";
import type { Month } from "@/components/billing/month.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  timeEntriesOptions,
  timeEntrySuggestionsOptions,
  timeEntrySummaryOptions,
} from "@/lib/workspaces/queries/time-entries";

import { personalMonthFilters } from "./personal-timesheet.logic";

type UsePersonalTimesheetOptions = {
  /** Whether the member may log time: the first entry is asked of them only. */
  canLog: boolean;
  /** False while the page shows the approvals instead. */
  enabled: boolean;
  month: Month;
  /** Today in the member's time zone. */
  today: string;
  workspaceId: string;
};

/**
 * The member's own time on the matter in one month: every entry of it, so a
 * total can be told from them, and the suggestions of one day, today until
 * another is chosen, while the month holds today. `isUnused` says that they
 * may log time here, never did, and today suggests none, once that is known.
 */
export const usePersonalTimesheet = ({
  canLog,
  enabled,
  month,
  today,
  workspaceId,
}: UsePersonalTimesheetOptions) => {
  const userId = useAuthenticatedUser().id;
  const isCurrent = isInMonth(today, month);
  // Null follows today past midnight; a chosen day stays.
  const [chosenDay, setChosenDay] = useState<string | null>(null);
  const suggestionDay = {
    date: chosenDay ?? today,
    timezoneId: Temporal.Now.timeZoneId(),
  };
  const entriesOptions = timeEntriesOptions(
    workspaceId,
    userId,
    personalMonthFilters(month),
  );
  const entries = queryView(useQuery({ ...entriesOptions, enabled }));
  useQueryViewError(entries, "PersonalTimesheet:entries-query");
  // Only an empty month asks where the last entry is.
  const summary = queryView(
    useQuery({
      ...timeEntrySummaryOptions(workspaceId, userId, month.start, month.end),
      enabled: enabled && entries.type === "empty",
    }),
  );
  useQueryViewError(summary, "PersonalTimesheet:summary-query");
  const suggestions = queryView(
    useQuery({
      ...timeEntrySuggestionsOptions(
        workspaceId,
        userId,
        suggestionDay.date,
        suggestionDay.timezoneId,
      ),
      enabled: enabled && isCurrent,
    }),
  );
  useQueryViewError(suggestions, "PersonalTimesheet:suggestions-query");
  const isUnused =
    canLog &&
    // Whoever looks through earlier days keeps the page they do it on.
    chosenDay === null &&
    entries.type === "empty" &&
    summary.type === "items" &&
    summary.items.latestDateWorked === null &&
    !(suggestions.type === "items" && suggestions.items.items.length > 0);
  return {
    entries,
    isCurrent,
    isUnused,
    setSuggestionDate: (date: string) =>
      setChosenDay(date === today ? null : date),
    suggestionDay,
    suggestions,
    summary,
  };
};

export type PersonalTimesheetView = ReturnType<typeof usePersonalTimesheet>;

export type PersonalEntry = Extract<
  PersonalTimesheetView["entries"],
  { type: "items" }
>["items"][number];
