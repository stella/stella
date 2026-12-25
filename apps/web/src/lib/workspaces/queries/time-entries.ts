import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { panic } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { TimeEntrySource, TimeEntryStatus } from "@stll/api-contract";
import type { TimeEntry } from "@stll/api-contract/time-entry-types";
import { pushEach } from "@stll/collections";

import { visitCursorPages } from "@/lib/infinite-query";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import {
  fetchTimeEntries,
  fetchTimeEntrySuggestions,
  fetchTimeEntrySummary,
} from "@/lib/workspaces/time-entries-api";

type TimeEntriesFilters = {
  userId?: string;
  scope?: "me";
  workItemId?: string;
  dateFrom?: string;
  dateTo?: string;
  status?: TimeEntryStatus;
  source?: TimeEntrySource;
  billable?: boolean;
  hasActiveTimer?: boolean;
};

type TimeEntriesListKey = {
  userId?: string | undefined;
  scope?: "me" | undefined;
  workItemId?: string | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  status?: TimeEntryStatus | undefined;
  source?: TimeEntrySource | undefined;
  billable?: boolean | undefined;
  hasActiveTimer?: boolean | undefined;
};

type PersonalTimeEntry = Pick<
  TimeEntry,
  | "userId"
  | "activityCode"
  | "billable"
  | "dateWorked"
  | "durationMinutes"
  | "id"
  | "narrative"
  | "narrativeLanguage"
  | "source"
  | "status"
  | "timerStartedAt"
  | "timezoneId"
>;

type PersonalTimeEntryPage = {
  items: PersonalTimeEntry[];
  nextCursor: string | null;
};

type PersonalTimeEntrySummary = {
  billedMinutes: number;
  entryCount: number;
  totalMinutes: number;
};

type TeamTimeEntrySummary = {
  members: {
    daily: { dateWorked: string; totalMinutes: number }[];
    email: string;
    image: string | null;
    name: string;
    userId: string;
  }[];
  totalTeamMinutes: number;
  viewerTotalMinutes: number;
};

const timeEntriesListKey = (key: TimeEntriesListKey) => ({
  userId: key.userId,
  scope: key.scope,
  workItemId: key.workItemId,
  dateFrom: key.dateFrom,
  dateTo: key.dateTo,
  status: key.status,
  source: key.source,
  billable: key.billable,
  hasActiveTimer: key.hasActiveTimer,
});

export const timeEntriesKeys = {
  root: () => ["timeEntries"],
  all: (workspaceId: string) => [...timeEntriesKeys.root(), workspaceId],
  // What the list shows depends on who asks (their own entries, or everyone's
  // for a reviewer), so it is keyed by the signed-in user too.
  list: (workspaceId: string, userId: string, key: TimeEntriesListKey) => [
    ...timeEntriesKeys.all(workspaceId),
    userId,
    timeEntriesListKey(key),
  ],
  byId: (workspaceId: string, id: string) => [
    ...timeEntriesKeys.all(workspaceId),
    id,
  ],
  summary: (
    workspaceId: string,
    userId: string,
    dateFrom: string,
    dateTo: string,
  ) => [
    ...timeEntriesKeys.all(workspaceId),
    userId,
    "summary",
    { dateFrom, dateTo },
  ],
  teamSummary: (
    workspaceId: string,
    userId: string,
    dateFrom: string,
    dateTo: string,
  ) => [
    ...timeEntriesKeys.all(workspaceId),
    userId,
    "teamSummary",
    { dateFrom, dateTo },
  ],
  suggestions: (
    workspaceId: string,
    userId: string,
    date: string,
    timezoneId: string,
  ) => [
    ...timeEntriesKeys.all(workspaceId),
    userId,
    "suggestions",
    { date, timezoneId },
  ],
};

const listTimeEntries = async ({
  workspaceId,
  filters,
  cursor,
  signal,
}: {
  workspaceId: string;
  filters: TimeEntriesFilters;
  cursor?: string;
  signal?: AbortSignal;
}) =>
  fetchTimeEntries({
    workspaceId,
    query: {
      ...filters,
      ...(cursor !== undefined && { cursor }),
    },
    signal,
  });

type ListPersonalTimeEntriesOptions = {
  cursor: string | undefined;
  filters: TimeEntriesFilters;
  signal: AbortSignal | undefined;
  workspaceId: string;
};

const listPersonalTimeEntries = async ({
  cursor,
  filters,
  signal,
  workspaceId,
}: ListPersonalTimeEntriesOptions): Promise<PersonalTimeEntryPage> => {
  const page = await listTimeEntries({
    workspaceId,
    filters,
    ...(cursor !== undefined && { cursor }),
    ...(signal !== undefined && { signal }),
  });
  return {
    items: page.items.map(
      ({
        userId,
        activityCode,
        billable,
        dateWorked,
        durationMinutes,
        id,
        narrative,
        narrativeLanguage,
        source,
        status,
        timerStartedAt,
        timezoneId,
      }) => ({
        userId,
        activityCode,
        billable,
        dateWorked,
        durationMinutes,
        id,
        narrative,
        narrativeLanguage,
        source,
        status,
        timerStartedAt,
        timezoneId,
      }),
    ),
    nextCursor: page.nextCursor,
  };
};

export const timeEntriesOptions = (
  workspaceId: string,
  userId: string,
  filters: TimeEntriesFilters = {},
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: timeEntriesKeys.list(workspaceId, userId, filters),
      // Every page: a caller filtering a whole matter (approvals, pending
      // counts) must not stop silently at the API's default page size.
      queryFn: async ({ signal }) => {
        const items: Awaited<ReturnType<typeof listTimeEntries>>["items"] = [];
        await visitCursorPages({
          getPage: async (cursor) =>
            await listTimeEntries({
              workspaceId,
              filters,
              ...(cursor !== undefined && { cursor }),
              signal,
            }),
          visit: (page) => {
            pushEach(items, page.items);
          },
        });
        return items;
      },
    }),
    {
      resources: [RESOURCE_TYPE.TIME_ENTRY],
      scope: { type: "workspace", workspaceId },
      // Submitting, approving and billing time reach the organization.
      organizationReads: [RESOURCE_TYPE.TIME_ENTRY],
    },
  );

export const timeEntriesInfiniteOptions = (
  workspaceId: string,
  userId: string,
  filters: TimeEntriesFilters & { scope: "me" },
) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: [
        ...timeEntriesKeys.list(workspaceId, userId, filters),
        "infinite",
      ],
      initialPageParam: "",
      queryFn: async ({ pageParam, signal }) =>
        await listPersonalTimeEntries({
          workspaceId,
          filters,
          cursor: pageParam.length > 0 ? pageParam : undefined,
          signal,
        }),
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    {
      resources: [RESOURCE_TYPE.TIME_ENTRY],
      scope: { type: "workspace", workspaceId },
      // Submitting, approving and billing time reach the organization.
      organizationReads: [RESOURCE_TYPE.TIME_ENTRY],
    },
  );

export const timeEntrySummaryOptions = (
  workspaceId: string,
  userId: string,
  dateFrom: string,
  dateTo: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: timeEntriesKeys.summary(workspaceId, userId, dateFrom, dateTo),
      queryFn: async ({ signal }) => {
        const summary = await fetchTimeEntrySummary({
          workspaceId,
          query: { dateFrom, dateTo },
          signal,
        });
        if (summary.scope !== "personal") {
          return panic("Expected a personal time-entry summary");
        }
        return {
          entryCount: summary.entryCount,
          totalMinutes: summary.totalMinutes,
          billedMinutes: summary.billedMinutes,
        } satisfies PersonalTimeEntrySummary;
      },
    }),
    {
      // Not refreshed by user: only the team's summary lists people.
      // Not refreshed by organization: only the team's summary lists people.
      // Not refreshed by workspace: only the team's summary lists people.
      resources: [RESOURCE_TYPE.TIME_ENTRY],
      scope: { type: "workspace", workspaceId },
      // Submitting, approving and billing time reach the organization.
      organizationReads: [RESOURCE_TYPE.TIME_ENTRY],
    },
  );

export const timeEntryTeamSummaryOptions = (
  workspaceId: string,
  userId: string,
  dateFrom: string,
  dateTo: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: timeEntriesKeys.teamSummary(
        workspaceId,
        userId,
        dateFrom,
        dateTo,
      ),
      queryFn: async ({ signal }) => {
        const summary = await fetchTimeEntrySummary({
          workspaceId,
          query: { dateFrom, dateTo, scope: "team" },
          signal,
        });
        if (summary.scope !== "team") {
          return panic("Expected a team time-entry summary");
        }
        return {
          viewerTotalMinutes: summary.viewerTotalMinutes,
          totalTeamMinutes: summary.totalTeamMinutes,
          members: summary.members.map(
            ({ daily, email, image, name, userId: memberUserId }) => ({
              daily: daily.map(({ dateWorked, totalMinutes }) => ({
                dateWorked,
                totalMinutes,
              })),
              email,
              image,
              name,
              userId: memberUserId,
            }),
          ),
        } satisfies TeamTimeEntrySummary;
      },
    }),
    {
      // The time of every member of the matter, by name.
      resources: [RESOURCE_TYPE.TIME_ENTRY, RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId },
      organizationReads: [
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.USER,
        RESOURCE_TYPE.ORGANIZATION,
        RESOURCE_TYPE.WORKSPACE,
      ],
    },
  );

export const timeEntrySuggestionsOptions = (
  workspaceId: string,
  userId: string,
  date: string,
  timezoneId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: timeEntriesKeys.suggestions(
        workspaceId,
        userId,
        date,
        timezoneId,
      ),
      queryFn: async ({ signal }) =>
        await fetchTimeEntrySuggestions({
          workspaceId,
          query: { date, timezoneId },
          signal,
        }),
    }),
    {
      // Suggested from the work of the day, with the rate and code it would take.
      // Organization events left out for workspace: a matter's status and members suggest no time.
      resources: [
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.RATE_ENTRY,
        RESOURCE_TYPE.BILLING_CODE,
        RESOURCE_TYPE.WORKSPACE,
      ],
      scope: { type: "workspace", workspaceId },
      organizationReads: [
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.RATE_ENTRY,
        RESOURCE_TYPE.BILLING_CODE,
        RESOURCE_TYPE.ORGANIZATION,
      ],
    },
  );
