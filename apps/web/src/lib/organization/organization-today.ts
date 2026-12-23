import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { todayFor } from "@stll/time";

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

/**
 * `readOrganizationToday` for a form's default date. Undefined until the
 * organization's settings are read, so a form never proposes another day.
 */
export const useOrganizationToday = (): string | undefined => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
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
    ? todayFor(view.items.timeZone).toString()
    : undefined;
};
