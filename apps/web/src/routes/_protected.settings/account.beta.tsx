import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import { redirectMovedSettings } from "@/routes/-organization-settings-route";
import { redirectRoute } from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/settings/account/beta")({
  beforeLoad: ({ location }) =>
    redirectMovedSettings("/settings/account/beta", location.search),
  ...redirectRoute(MOVED_SETTINGS["/settings/account/beta"].to),
});
