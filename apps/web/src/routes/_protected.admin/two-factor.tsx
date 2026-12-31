import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import { redirectRoute } from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/admin/two-factor")({
  ...redirectRoute(MOVED_SETTINGS["/admin/two-factor"].to),
});
