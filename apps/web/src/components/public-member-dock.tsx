import { useState } from "react";
import type { ReactElement } from "react";

import { FramePart } from "@/components/frame-part";
import { InspectorLoadFailure } from "@/components/inspector/inspector-load-failure";
import {
  PUBLIC_RAIL_STATUS,
  PublicInspectorDock,
  PublicInspectorRail,
} from "@/components/public-inspector-rail";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

const loadMemberInspector = async () => ({
  default: (await import("@/components/public-member-inspector"))
    .PublicMemberInspector,
});

type PublicMemberDockProps = {
  /** Override for the body of the member's inspector. */
  sessionInspector?: ReactElement | undefined;
  user: AuthenticatedUser;
};

// Keep the opened rail across retries without reading another visit's tabs.
const MemberDock = (props: PublicMemberDockProps) => {
  const [expanded, setExpanded] = useState(false);
  return (
    <FramePart
      load={loadMemberInspector}
      props={props}
      place={{
        wrap: (notice) => (
          <PublicInspectorDock expanded={expanded}>
            <InspectorLoadFailure
              expanded={expanded}
              onToggle={() => setExpanded(!expanded)}
            >
              {notice}
            </InspectorLoadFailure>
          </PublicInspectorDock>
        ),
      }}
      pending={<PublicInspectorRail status={PUBLIC_RAIL_STATUS.pending} />}
    />
  );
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
  <MemberDock
    key={`${user.activeOrganizationId}:${user.id}`}
    sessionInspector={sessionInspector}
    user={user}
  />
);
