import { createFileRoute } from "@tanstack/react-router";

import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";

export const Route = createFileRoute("/_protected/settings/")({
  staticData: {
    redirectTarget: redirectTarget("/settings/account/profile"),
    presentation: routePresentation({ type: "inherit" }),
  },
  component: redirectRouteComponent(),
});
