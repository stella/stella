import type { PropsWithChildren, ReactNode } from "react";

import { cn } from "@stll/ui/utils";

import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/** Configuration admission is independent of permission to use chat. */
export const AIProviderSettingsBoundary = ({
  children,
  pending,
}: PropsWithChildren<{
  /** What stands in for the settings while admission is read (their
   *  pending phase). */
  pending: ReactNode;
}>): ReactNode => {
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
    return <SettledQueryViewFeedback view={view} />;
  }
  const isUnconfirmed = view.refetchError !== undefined;
  if (view.items.providerConfiguration !== "allowed") {
    return isUnconfirmed ? <SettledQueryViewFeedback view={view} /> : null;
  }
  // A failed refresh hides the controls but keeps them mounted: the form
  // holds unsaved edits, which must survive until a retry confirms admission.
  return (
    <>
      {isUnconfirmed && <SettledQueryViewFeedback view={view} />}
      <div className={cn(!isUnconfirmed && "contents")} hidden={isUnconfirmed}>
        {children}
      </div>
    </>
  );
};
