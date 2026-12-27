import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";

import { cn } from "@stll/ui/utils";

import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { showsProviderSettings } from "@/routes/_protected.settings/-components/settings-availability.logic";

/** Whether the settings below show, as far as the app has already read it:
 *  asking sends no request. */
export const useProviderSettingsKnownShown = (): boolean => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  return showsProviderSettings(
    queryView(
      useQuery({
        ...aiAvailabilityOptions({
          organizationId: activeOrganizationId,
          userId,
        }),
        enabled: false,
      }),
    ),
  );
};

/** Configuration admission is independent of permission to use chat. */
export const AIProviderSettingsBoundary = ({
  children,
  pending,
  withheld,
}: {
  /** The settings; `hidden` while a failed refresh keeps them out of sight. */
  children: (state: { hidden: boolean }) => ReactNode;
  /** What stands in for the settings while admission is read (their
   *  pending phase). */
  pending: ReactNode;
  /** What stays in sight while the settings are not. */
  withheld: ReactNode;
}): ReactNode => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const query = useChromeQuery(
    aiAvailabilityOptions({ organizationId: activeOrganizationId, userId }),
  );
  const view = queryView(query);
  useQueryViewError(view, "AIProviderSettingsBoundary:availability-query");
  if (view.type === "pending") {
    return pending;
  }
  if (view.type !== "items") {
    return (
      <>
        <SettledQueryViewFeedback view={view} />
        {withheld}
      </>
    );
  }
  const isUnconfirmed = view.refetchError !== undefined;
  if (view.items.providerConfiguration !== "allowed") {
    return (
      <>
        {isUnconfirmed && <SettledQueryViewFeedback view={view} />}
        {withheld}
      </>
    );
  }
  const shown = showsProviderSettings(view);
  // A failed refresh hides the controls but keeps them mounted: the form
  // holds unsaved edits, which must survive until a retry confirms admission.
  return (
    <>
      {isUnconfirmed && <SettledQueryViewFeedback view={view} />}
      <div className={cn(shown && "contents")} hidden={!shown}>
        {children({ hidden: !shown })}
      </div>
      {!shown && withheld}
    </>
  );
};
