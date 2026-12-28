import type { ReactNode } from "react";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useOrganizationToday } from "@/lib/organization/organization-today";

type OrganizationTodayGateProps = {
  children: (today: string) => ReactNode;
};

/**
 * Renders a form that starts on the organization's day once that day is known.
 * One mounted earlier would have no date to show.
 */
export const OrganizationTodayGate = ({
  children,
}: OrganizationTodayGateProps) => {
  const today = useOrganizationToday();
  return today.type === "items" ? (
    <>{children(today.items)}</>
  ) : (
    <div className="p-4">
      <QueryViewFeedback view={today} />
    </div>
  );
};
