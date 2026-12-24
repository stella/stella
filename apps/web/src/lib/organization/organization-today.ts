import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { todayFor } from "@stll/time";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useDayReading } from "@/lib/organization/day-reading";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { organizationSettingsOptions } from "@/queries/organization-settings";

type OrganizationCaller = Parameters<typeof organizationSettingsOptions>[0];

/**
 * The organization's calendar day now, as `YYYY-MM-DD`. The API dates invoices
 * and payments by this day, which can differ from the day on the person's
 * device; `localISODate` is the device's day.
 */
export const readOrganizationToday = async (
  queryClient: QueryClient,
  caller: OrganizationCaller,
): Promise<string> => {
  const { timeZone } = await queryClient.query(
    organizationSettingsOptions(caller),
  );
  return todayFor(timeZone).toString();
};

/**
 * The organization's calendar day and the time zone it is read in, for a
 * reader that also places a day on the clock.
 */
export const useOrganizationCalendar = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery({
      ...organizationSettingsOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
      select: (settings) => settings.timeZone,
    }),
  );
  useQueryViewError(view, "useOrganizationToday:query");
  // Before the settings are read no day is returned, whatever zone is asked.
  const timeZone = view.type === "items" ? view.items : "UTC";
  const { today } = useDayReading(timeZone);
  return view.type === "items" ? { ...view, items: { timeZone, today } } : view;
};

/**
 * The organization's calendar day while the component is mounted; it moves on
 * at the organization's midnight. A form that starts on it mounts inside
 * `OrganizationTodayGate` and keeps null, not a copy of the day, until the
 * person picks a date: null follows the day.
 */
export const useOrganizationToday = () => {
  const calendar = useOrganizationCalendar();
  return calendar.type === "items"
    ? { ...calendar, items: calendar.items.today }
    : calendar;
};

/**
 * Whether a date the organization keeps, such as a due date, is over on its
 * calendar. Nothing is claimed to be over before the organization's day is
 * known.
 */
export const useIsPastOrganizationDay = () => {
  const today = useOrganizationToday();
  return (date: string) => today.type === "items" && date < today.items;
};
