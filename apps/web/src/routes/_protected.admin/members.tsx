import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/admin/members")({
  staticData: {
    redirectTarget: redirectTarget(MOVED_SETTINGS["/admin/members"].to),
  },
  component: redirectRouteComponent(),
});
