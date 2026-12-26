import {
  createFileRoute,
  notFound,
  Outlet,
  rootRouteId,
} from "@tanstack/react-router";

import { PageNotFound } from "@/components/route-components";
import { isPublicLawEnabled } from "@/lib/public-law-launch";
import {
  APP_FRAME_SCOPE,
  MEMBER_PROVIDER_SCOPES,
} from "@/routes/-app-frame-scope";
import { LeafPendingView } from "@/routes/-route-pending-view";
import { PublicLawShell } from "@/routes/law/-components/public-law-shell";

export const Route = createFileRoute("/law")({
  staticData: {
    appFrame: APP_FRAME_SCOPE.shell,
    providerScopes: MEMBER_PROVIDER_SCOPES,
  },
  beforeLoad: () => {
    if (!isPublicLawEnabled()) {
      // The shell is not drawn, so the root shows its page with the landmark.
      throw notFound({ routeId: rootRouteId });
    }
  },
  component: LawRouteComponent,
  // A page's loading view is its own (the readers, the lists), drawn inside
  // the shell while the shell stays; only a load of the shell itself shows
  // the page's view alone.
  pendingComponent: LeafPendingView,
  notFoundComponent: PageNotFound,
});

function LawRouteComponent() {
  return <PublicLawShell content={<Outlet />} />;
}
