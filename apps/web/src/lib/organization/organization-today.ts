import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { todayFor } from "@stll/time";
import { useClockReading } from "@stll/ui/effects";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { organizationSettingsOptions } from "@/lib/organization/settings-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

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

const DAY_CHECK_INTERVAL_MS = 60_000;

/**
 * The organization's calendar day while the component is mounted; it moves on
 * at the organization's midnight. A form that starts on it mounts inside
 * `OrganizationTodayGate` and keeps null, not a copy of the day, until the
 * person picks a date: null follows the day.
 */
export const useOrganizationToday = () => {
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
  const today = useClockReading(DAY_CHECK_INTERVAL_MS, () =>
    todayFor(timeZone).toString(),
  );
  return view.type === "items" ? { ...view, items: today } : view;
};
