import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import { redirectRouteComponent } from "@/routes/-route-pending-view";

export const Route = createFileRoute("/_protected/admin/anonymization")({
  component: redirectRouteComponent({
    to: MOVED_SETTINGS["/admin/anonymization"].to,
  }),
});
