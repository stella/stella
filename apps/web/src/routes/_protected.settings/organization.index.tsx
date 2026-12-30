import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import { redirectMovedSettings } from "@/routes/-organization-settings-route";
import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/settings/organization/")({
  beforeLoad: ({ location }) =>
    redirectMovedSettings("/settings/organization", location.search),
  // Names the page the redirect leads to, so a cold load draws its shape.
  staticData: {
    redirectTarget: redirectTarget(MOVED_SETTINGS["/settings/organization"].to),
  },
  component: redirectRouteComponent(),
});
