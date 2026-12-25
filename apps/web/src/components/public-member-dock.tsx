import { lazy, Suspense } from "react";
import type { ReactElement } from "react";

import {
  PUBLIC_RAIL_STATUS,
  PublicInspectorRail,
} from "@/components/public-inspector-rail";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

const LazyPublicMemberInspector = lazy(async () => {
  const module = await import("@/components/public-member-inspector");
  return { default: module.PublicMemberInspector };
});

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
  <Suspense
    fallback={<PublicInspectorRail status={PUBLIC_RAIL_STATUS.pending} />}
  >
    <LazyPublicMemberInspector
      key={`${user.activeOrganizationId}:${user.id}`}
      sessionInspector={sessionInspector}
      user={user}
    />
  </Suspense>
);
