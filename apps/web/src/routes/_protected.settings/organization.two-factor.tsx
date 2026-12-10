import { createFileRoute } from "@tanstack/react-router";

import { pageTitle } from "@/lib/page-title";
import { routePresentation } from "@/routes/-route-presentation";

import { OrganizationTwoFactorPage } from "./-organization.two-factor.page";
import { OrganizationTwoFactorPending } from "./-organization.two-factor.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/two-factor",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "settings.organization.twoFactor.title",
      to: "/settings/organization/two-factor",
    }),
  },
  head: () => ({
    meta: [{ title: pageTitle("settings.organization.twoFactor.title") }],
  }),
  component: OrganizationTwoFactorPage,
  pendingComponent: OrganizationTwoFactorPending,
});
