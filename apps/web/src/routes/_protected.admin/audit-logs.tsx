import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import { redirectRoute } from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/admin/audit-logs")({
  ...redirectRoute(MOVED_SETTINGS["/admin/audit-logs"].to),
});
