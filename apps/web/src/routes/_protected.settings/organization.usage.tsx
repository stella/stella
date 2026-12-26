import { createFileRoute, redirect } from "@tanstack/react-router";

import { env } from "@/env";
import { getAnalytics } from "@/lib/analytics/provider";
import { prefetchRouteQuery } from "@/lib/react-query";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";
import { usagePoliciesOptions } from "@/routes/_protected.settings/organization/-queries/usage-policies";

import { UsageSettingsPage } from "./-organization.usage.page";
import { UsagePending } from "./-organization.usage.pending";

export const Route = createFileRoute("/_protected/settings/organization/usage")(
  {
    staticData: {
      presentation: settingsPresentation("/settings/organization/usage"),
    },
    // A deployment without plans has nothing to show here.
    beforeLoad: () => {
      if (!env.VITE_FEATURE_USAGE) {
        redirect({
          to: "/settings/organization/general",
          replace: true,
          throw: true,
        });
      }
    },
    loader: async ({ context }) => {
      await prefetchRouteQuery(
        context.queryClient,
        usagePoliciesOptions,
        (error: unknown) => {
          getAnalytics().captureError(error, {
            fingerprintKey: "admin.usage.loader:failure",
            scope: {
              type: "request",
              method: "GET",
              routeTemplate: "/_protected/settings/organization/usage",
            },
          });
        },
      );
    },
    component: UsageSettingsPage,
    pendingComponent: UsagePending,
    head: () => ({
      meta: [{ title: settingsPageTitle("/settings/organization/usage") }],
    }),
  },
);
