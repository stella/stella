import {
  createFileRoute,
  notFound,
  Outlet,
  rootRouteId,
} from "@tanstack/react-router";

import { PageNotFound } from "@/components/route-components";
import { legacyToolsRoutesServed } from "@/lib/knowledge/public-tools-path";
import {
  APP_FRAME_SCOPE,
  MEMBER_PROVIDER_SCOPES,
} from "@/routes/-app-frame-scope";
import { LeafPendingView } from "@/routes/-route-pending-view";
import { PublicToolsShell } from "@/routes/tools/-components/public-tools-shell";

// The older top-level tools pages. They answer only while Knowledge needs an
// account, and go once the Knowledge flag is permanent.
export const Route = createFileRoute("/tools")({
  staticData: {
    appFrame: APP_FRAME_SCOPE.shell,
    providerScopes: MEMBER_PROVIDER_SCOPES,
  },
  beforeLoad: () => {
    if (!legacyToolsRoutesServed()) {
      // The shell is not drawn, so the root shows its page with the landmark.
      throw notFound({ routeId: rootRouteId });
    }
  },
  component: ToolsRouteComponent,
  pendingComponent: LeafPendingView,
  notFoundComponent: PageNotFound,
});

function ToolsRouteComponent() {
  return <PublicToolsShell content={<Outlet />} />;
}
