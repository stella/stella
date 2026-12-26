import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import { redirectMovedSettings } from "@/routes/-organization-settings-route";
import { redirectRouteComponent } from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/settings/organization/")({
  beforeLoad: ({ search }) =>
    redirectMovedSettings("/settings/organization", search),
  // Names the page the redirect leads to, so a cold load draws its shape.
  component: redirectRouteComponent({
    to: MOVED_SETTINGS["/settings/organization"].to,
  }),
});
