import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/admin/sso")({
  staticData: {
    redirectTarget: redirectTarget(MOVED_SETTINGS["/admin/sso"].to),
  },
  component: redirectRouteComponent(),
});
