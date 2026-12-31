import { createFileRoute } from "@tanstack/react-router";

import { redirectRoute } from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";

export const Route = createFileRoute("/_protected/settings/")({
  ...redirectRoute("/settings/account/profile", {
    presentation: routePresentation({ type: "inherit" }),
  }),
});
