import { queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type MyTimeSuggestionsRange = {
  startDate: string;
  endDate: string;
  timezoneId: string;
};

const myTimeSuggestionsKeys = {
  all: (organizationId: string) => ["myTimeSuggestions", organizationId],
  range: (
    organizationId: string,
    userId: string,
    { startDate, endDate, timezoneId }: MyTimeSuggestionsRange,
  ) => [
    ...myTimeSuggestionsKeys.all(organizationId),
    userId,
    { startDate, endDate, timezoneId },
  ],
};

const fetchMyTimeSuggestions = async (
  { startDate, endDate, timezoneId }: MyTimeSuggestionsRange,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api["time-entries"].me.suggestions.get({
      query: { startDate, endDate, timezoneId },
      fetch: { signal },
    }),
  );

export type MyTimeSuggestionRange = Awaited<
  ReturnType<typeof fetchMyTimeSuggestions>
>;

/** Pending suggestions across every accessible matter for up to a week. */
export const myTimeSuggestionsOptions = (
  organizationId: string,
  userId: string,
  range: MyTimeSuggestionsRange,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: myTimeSuggestionsKeys.range(organizationId, userId, range),
      queryFn: async ({ signal }) =>
        await fetchMyTimeSuggestions(range, signal),
    }),
    {
      // A suggestion names its matter and carries the rate it would be billed at.
      // Not refreshed by entity: every change of a document would prepare the suggestions again; its name follows with the next read.
      resources: [
        RESOURCE_TYPE.TIME_ENTRY,
        RESOURCE_TYPE.WORKSPACE,
        RESOURCE_TYPE.RATE_TABLE,
        RESOURCE_TYPE.RATE_ENTRY,
        RESOURCE_TYPE.BILLING_CODE,
        RESOURCE_TYPE.ORGANIZATION,
      ],
      scope: { type: "organization", organizationId, userId },
    },
  );
