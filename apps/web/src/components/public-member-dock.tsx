import { useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { framePart } from "@/components/frame-part";
import { InspectorLoadFailure } from "@/components/inspector/inspector-load-failure";
import {
  PUBLIC_RAIL_STATUS,
  PublicInspectorDock,
  PublicInspectorRail,
} from "@/components/public-inspector-rail";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

// The member scope is still loading. Do not read another visit's tabs.
const DockFailure = ({ children }: { children: ReactNode }) => {
  const [expanded, setExpanded] = useState(false);
  return (
    <PublicInspectorDock expanded={expanded}>
      <InspectorLoadFailure
        expanded={expanded}
        onToggle={() => setExpanded(!expanded)}
      >
        {children}
      </InspectorLoadFailure>
    </PublicInspectorDock>
  );
};

const LazyPublicMemberInspector = framePart(
  async () => {
    const module = await import("@/components/public-member-inspector");
    return { default: module.PublicMemberInspector };
  },
  { wrap: (notice) => <DockFailure>{notice}</DockFailure> },
  () => <PublicInspectorRail status={PUBLIC_RAIL_STATUS.pending} />,
);

type PublicMemberDockProps = {
  /** Override for the body of the member's inspector. */
  sessionInspector?: ReactElement | undefined;
  user: AuthenticatedUser;
};

/**
 * Where a public page docks a member's inspector. The page is served to
 * visitors too, so everything only a member uses loads from here on demand.
 * Another member or organization is another inspector: nothing the last one
 * held in memory carries over.
 */
export const PublicMemberDock = ({
  sessionInspector,
  user,
}: PublicMemberDockProps) => (
  <LazyPublicMemberInspector
    key={`${user.activeOrganizationId}:${user.id}`}
    sessionInspector={sessionInspector}
    user={user}
  />
);
