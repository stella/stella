import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { Temporal, todayFor } from "@stll/time";
import { useNow } from "@stll/ui/effects";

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
 * `OrganizationTodayGate`.
 */
export const useOrganizationToday = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const now = useNow(DAY_CHECK_INTERVAL_MS);
  const view = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
    ),
  );
  useQueryViewError(view, "useOrganizationToday:query");
  return view.type === "items"
    ? {
        ...view,
        items: todayFor(
          view.items.timeZone,
          Temporal.Instant.fromEpochMilliseconds(now),
        ).toString(),
      }
    : view;
};
