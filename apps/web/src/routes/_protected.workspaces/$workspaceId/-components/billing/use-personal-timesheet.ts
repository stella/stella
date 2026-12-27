import { useState } from "react";

import { useQuery } from "@tanstack/react-query";

import { Temporal } from "@stll/time";

import { isInMonth } from "@/components/billing/month.logic";
import type { Month } from "@/components/billing/month.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { myTimeSuggestionsOptions } from "@/lib/workspaces/queries/my-time-suggestions";
import type { MyTimeSuggestionRange } from "@/lib/workspaces/queries/my-time-suggestions";
import {
  timeEntriesOptions,
  timeEntrySuggestionsOptions,
  timeEntrySummaryOptions,
} from "@/lib/workspaces/queries/time-entries";

import {
  latestSuggestedDay,
  personalMonthFilters,
  weekBefore,
} from "./personal-timesheet.logic";

type RecentSuggestionsOptions = {
  enabled: boolean;
  timezoneId: string;
  today: string;
  workspaceId: string;
};

type RecentSuggestions =
  | { type: "pending" }
  | {
      type: "failed";
      view: QueryView<MyTimeSuggestionRange, Error>;
    }
  /** The latest day with suggestions; null when the two weeks have none. */
  | { type: "known"; date: string | null };

/** Where the matter last had suggestions in the two weeks before today. The
 *  earlier week is read only when the later one has none. */
const useRecentSuggestions = ({
  enabled,
  timezoneId,
  today,
  workspaceId,
}: RecentSuggestionsOptions): RecentSuggestions => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const weekOptions = (daysBack: number) =>
    myTimeSuggestionsOptions(activeOrganizationId, userId, {
      ...weekBefore(today, daysBack),
      timezoneId,
    });
  const lastWeek = queryView(useQuery({ ...weekOptions(1), enabled }));
  useQueryViewError(lastWeek, "PersonalTimesheet:suggestions-query");
  const inLastWeek =
    lastWeek.type === "items"
      ? latestSuggestedDay(lastWeek.items, workspaceId)
      : null;
  const weekBeforeLast = queryView(
    useQuery({
      ...weekOptions(8),
      enabled: enabled && lastWeek.type === "items" && inLastWeek === null,
    }),
  );
  useQueryViewError(weekBeforeLast, "PersonalTimesheet:suggestions-query");
  if (inLastWeek !== null) {
    return { type: "known", date: inLastWeek };
  }
  const inWeekBefore =
    weekBeforeLast.type === "items"
      ? latestSuggestedDay(weekBeforeLast.items, workspaceId)
      : null;
  if (inWeekBefore !== null) {
    return { type: "known", date: inWeekBefore };
  }
  // A week read before says nothing about today once reading it again failed.
  const failed = [lastWeek, weekBeforeLast].find(
    (view) => queryViewError(view) !== undefined,
  );
  if (failed !== undefined) {
    return { type: "failed", view: failed };
  }
  return lastWeek.type === "items" && weekBeforeLast.type === "items"
    ? { type: "known", date: null }
    : { type: "pending" };
};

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
 * total can be told from them, and the suggestions of one day, while the month
 * holds today: today, until another is chosen. Before their first entry, a day
 * without suggestions gives way to the latest of the last two weeks that has
 * some. `isUnused` says that they may log time here, never did, and that none
 * of these days suggests any, which only the month of today can say: another
 * one was gone to, and is left the same way. `isDeciding` that this is not known yet.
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
  const timezoneId = Temporal.Now.timeZoneId();
  // Null until someone chooses. A chosen day stays; `today` follows midnight.
  const [choice, setChoice] = useState<
    { type: "today" } | { type: "day"; date: string } | null
  >(null);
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
  const isFirstEntryAsked =
    canLog &&
    isCurrent &&
    // Whoever looks through the days keeps the page they do it on.
    choice === null &&
    entries.type === "empty" &&
    summary.type === "items" &&
    summary.items.latestDateWorked === null;
  const suggestionsOn = (date: string) => ({
    ...timeEntrySuggestionsOptions(workspaceId, userId, date, timezoneId),
    enabled: enabled && isCurrent,
  });
  const todays = queryView(useQuery(suggestionsOn(today)));
  const hasNoneToday =
    todays.type === "items" && todays.items.items.length === 0;
  const looksBack = enabled && isFirstEntryAsked && hasNoneToday;
  const recent = useRecentSuggestions({
    enabled: looksBack,
    timezoneId,
    today,
    workspaceId,
  });
  const recentDay = looksBack && recent.type === "known" ? recent.date : null;
  const suggestionDay = {
    date: choice?.type === "day" ? choice.date : (recentDay ?? today),
    timezoneId,
  };
  const suggestions = queryView(useQuery(suggestionsOn(suggestionDay.date)));
  useQueryViewError(suggestions, "PersonalTimesheet:suggestions-query");
  const isDeciding =
    canLog &&
    choice === null &&
    entries.type === "empty" &&
    (summary.type === "pending" ||
      (isFirstEntryAsked && todays.type === "pending") ||
      (looksBack && recent.type === "pending"));
  return {
    entries,
    isCurrent,
    isDeciding,
    isUnused:
      isFirstEntryAsked &&
      !isDeciding &&
      recentDay === null &&
      !(todays.type === "items" && todays.items.items.length > 0),
    /** Keeps an earlier day open that the page itself chose: its first entry
     *  would lead back to today, away from what else that day suggests. */
    keepSuggestionDay: () => {
      if (recentDay !== null) {
        setChoice({ type: "day", date: recentDay });
      }
    },
    /** Why the last two weeks could not be looked through. */
    recentFailure: looksBack && recent.type === "failed" ? recent.view : null,
    setSuggestionDate: (date: string) =>
      setChoice(date === today ? { type: "today" } : { type: "day", date }),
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
