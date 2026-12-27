import { Temporal } from "@stll/time";

import type { Month } from "@/components/billing/month.logic";
import type { MyTimeSuggestionRange } from "@/lib/workspaces/queries/my-time-suggestions";

/** What the page and its loader ask the list for: the member's own month. */
export const personalMonthFilters = ({ start, end }: Month) =>
  ({ dateFrom: start, dateTo: end, scope: "me" }) as const;

/** The seven days that end `daysBack` days before today; a range of the
 *  suggestions read is a week at most. */
export const weekBefore = (today: string, daysBack: number) => {
  const last = Temporal.PlainDate.from(today).subtract({ days: daysBack });
  return {
    startDate: last.subtract({ days: 6 }).toString(),
    endDate: last.toString(),
  };
};

/** The latest day of a range on which the matter has suggestions. */
export const latestSuggestedDay = (
  { days }: Pick<MyTimeSuggestionRange, "days">,
  workspaceId: string,
) =>
  days.findLast(({ matters }) =>
    matters.some(
      ({ matter, items }) => matter.id === workspaceId && items.length > 0,
    ),
  )?.date ?? null;
