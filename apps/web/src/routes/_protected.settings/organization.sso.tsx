import { createFileRoute } from "@tanstack/react-router";

import { pageTitle } from "@/lib/page-title";
import { routePresentationWithSearchView } from "@/routes/-route-presentation";

import { ssoSetupSearchSchema } from "./-organization.sso-search.logic";
import { OrganizationSsoPage } from "./-organization.sso.page";
import { OrganizationSsoPending } from "./-organization.sso.pending";

export const Route = createFileRoute("/_protected/settings/organization/sso")({
  validateSearch: ssoSetupSearchSchema,
  staticData: {
    // An open setup (`?setup=`) is the trail's last crumb, named after its
    // provider; the SSO crumb then links back to the overview.
    presentation: routePresentationWithSearchView(
      {
        type: "label",
        labelKey: "settings.organization.sso.title",
        to: "/settings/organization/sso",
      },
      { view: "sso-setup", param: "setup" },
    ),
  },
  head: () => ({
    meta: [{ title: pageTitle("settings.organization.sso.title") }],
  }),
  component: OrganizationSsoPage,
  pendingComponent: OrganizationSsoPending,
});
