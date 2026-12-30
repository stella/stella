import { createFileRoute } from "@tanstack/react-router";

import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import { redirectMovedSettings } from "@/routes/-organization-settings-route";
import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

/*
 * stella desktop is linked from Settings → Connections. This address stays
 * for the links that still open it (older desktop builds, bookmarks): the
 * `_protected` guard has already moved a linking challenge out of the
 * address bar into this tab's session storage, so the connections page
 * picks it up after the redirect.
 */
export const Route = createFileRoute("/_protected/settings/account/desktop")({
  beforeLoad: ({ location }) =>
    redirectMovedSettings("/settings/account/desktop", location.search),
  // Named for the page the redirect leads to, so a cold load draws its
  // title, crumb and shape.
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/account/connections") }],
  }),
  staticData: {
    redirectTarget: redirectTarget(
      MOVED_SETTINGS["/settings/account/desktop"].to,
    ),
    presentation: settingsPresentation("/settings/account/connections"),
  },
  component: redirectRouteComponent(),
});
