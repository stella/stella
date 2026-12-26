import type { Month } from "@/components/billing/month.logic";

/** What the page and its loader ask the list for: the member's own month. */
export const personalMonthFilters = ({ start, end }: Month) =>
  ({ dateFrom: start, dateTo: end, scope: "me" }) as const;
