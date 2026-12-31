import { createFileRoute } from "@tanstack/react-router";

import { getAnalytics } from "@/lib/analytics/provider";
import { prefetchRouteQuery, settlePageParts } from "@/lib/react-query";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";
import { organizationAnonymizationBlacklistOptions } from "@/routes/_protected.settings/organization/-queries/anonymization-blacklist";

import { OrganizationAnonymizationPage } from "./-organization.anonymization.page";
import { AnonymizationPending } from "./-organization.anonymization.pending";

const reportReadError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey: "settings.anonymization.loader:failure",
    scope: {
      type: "request",
      method: "GET",
      routeTemplate: "/_protected/settings/organization/anonymization",
    },
  });
};

export const Route = createFileRoute(
  "/_protected/settings/organization/anonymization",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/anonymization"),
  },
  // The terms stand over the rest of the page, so they arrive with it.
  loader: async ({ context }) => {
    await settlePageParts(
      async () =>
        await prefetchRouteQuery(
          context.queryClient,
          organizationAnonymizationBlacklistOptions({
            organizationId: context.user.activeOrganizationId,
          }),
          reportReadError,
        ),
      reportReadError,
    );
  },
  head: () => ({
    meta: [
      { title: settingsPageTitle("/settings/organization/anonymization") },
    ],
  }),
  component: OrganizationAnonymizationPage,
  pendingComponent: AnonymizationPending,
});
