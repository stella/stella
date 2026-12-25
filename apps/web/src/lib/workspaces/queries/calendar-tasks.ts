import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { ConditionNode } from "@/lib/types";
import { normalizeVisibleFieldIds } from "@/lib/workspaces/queries/entities.logic";
import type { ViewSort } from "@/lib/workspaces/queries/entities.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type CalendarTasksKey = {
  workspaceId: string;
  dateFrom: string;
  dateTo: string;
  datePropertyIds: string[];
  endDatePropertyId?: string | undefined;
  filters: ConditionNode[];
  sorts: ViewSort[];
};

export const calendarTasksKeys = {
  all: (workspaceId: string) => ["calendar-tasks", workspaceId],
  range: ({
    dateFrom,
    datePropertyIds,
    dateTo,
    endDatePropertyId,
    filters,
    sorts,
    workspaceId,
  }: CalendarTasksKey) => [
    ...calendarTasksKeys.all(workspaceId),
    {
      dateFrom,
      dateTo,
      datePropertyIds: normalizeVisibleFieldIds(datePropertyIds),
      endDatePropertyId,
      filters,
      sorts,
    },
  ],
};

const fetchCalendarTasks = async ({
  signal,
  ...key
}: CalendarTasksKey & { signal?: AbortSignal }) => {
  const response = await api
    .tasks({ workspaceId: key.workspaceId })
    .calendar.post(
      {
        dateFrom: key.dateFrom,
        dateTo: key.dateTo,
        datePropertyIds: normalizeVisibleFieldIds(key.datePropertyIds),
        ...(key.endDatePropertyId && {
          endDatePropertyId: key.endDatePropertyId,
        }),
        filters: key.filters,
        sorts: key.sorts,
      },
      { fetch: { signal: signal ?? null } },
    );

  return unwrapApiResponse(response).tasks;
};

export type CalendarTask = Awaited<
  ReturnType<typeof fetchCalendarTasks>
>[number];

export const calendarTasksOptions = (
  key: CalendarTasksKey,
  organizationId: string,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: calendarTasksKeys.range(key),
      queryFn: async ({ signal }) =>
        await fetchCalendarTasks({ ...key, signal }),
    }),
    {
      // Not refreshed by entity_version: tasks are placed by their dates, never by a count of versions.
      resources: [
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.FIELD,
        RESOURCE_TYPE.PROPERTY,
      ],
      scope: { type: "workspace", workspaceId: key.workspaceId },
      organizationReads: { organizationId, resources: [RESOURCE_TYPE.USER] },
    },
  );
