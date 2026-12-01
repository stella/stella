import { createFileRoute, redirect } from "@tanstack/react-router";

import { pageTitle } from "@/lib/page-title";
import { redirectRouteComponent } from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";

/*
 * stella desktop is linked from Settings → Connections. This address stays
 * for the links that still open it (older desktop builds, bookmarks): the
 * `_protected` guard has already moved a linking challenge out of the
 * address bar into this tab's session storage, so the connections page
 * picks it up after the redirect.
 */
export const Route = createFileRoute("/_protected/settings/account/desktop")({
  beforeLoad: () => {
    redirect({
      to: "/settings/account/connections",
      replace: true,
      throw: true,
    });
  },
  // Named for the page the redirect leads to, so a cold load draws its
  // title, crumb and shape.
  head: () => ({ meta: [{ title: pageTitle("settings.connections.title") }] }),
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "settings.connections.title",
      to: "/settings/account/connections",
    }),
  },
  component: redirectRouteComponent({ to: "/settings/account/connections" }),
});
