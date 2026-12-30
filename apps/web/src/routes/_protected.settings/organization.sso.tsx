import { createFileRoute } from "@tanstack/react-router";

import { ssoSetupSearchSchema } from "@/features/sso/sso-setup-search.logic";
import { getAnalytics } from "@/lib/analytics/provider";
import { organizationListOptions } from "@/lib/organization/list-options";
import { prefetchRouteQuery } from "@/lib/react-query";
import { routePresentationWithSearchView } from "@/routes/-route-presentation";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { OrganizationSsoPage } from "./-organization.sso.page";
import { OrganizationSsoPending } from "./-organization.sso.pending";

export const Route = createFileRoute("/_protected/settings/organization/sso")({
  validateSearch: ssoSetupSearchSchema,
  // The page names the organization beside its settings; without the name, the
  // line keeps its pending face, so a failed read never fails the route.
  loader: async ({ context }) =>
    await prefetchRouteQuery(
      context.queryClient,
      organizationListOptions(context.user.id),
      (error) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "settings.sso.loader.organizationList:failure",
          scope: {
            type: "request",
            method: "GET",
            routeTemplate: "/_protected/settings/organization/sso",
          },
        });
      },
    ),
  staticData: {
    // An open setup (`?setup=`) is the trail's last crumb, named after its
    // provider; the SSO crumb then links back to the overview.
    presentation: routePresentationWithSearchView(
      settingsPresentation("/settings/organization/sso"),
      { view: "sso-setup", param: "setup" },
    ),
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/sso") }],
  }),
  component: OrganizationSsoPage,
  pendingComponent: OrganizationSsoPending,
});
