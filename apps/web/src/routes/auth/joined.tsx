import { createFileRoute, redirect } from "@tanstack/react-router";
import { panic } from "better-result";

import { getAnalytics } from "@/lib/analytics/provider";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { pageTitle } from "@/lib/page-title";
import { prefetchRouteQuery } from "@/lib/react-query";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

import { JoinedPage } from "./-joined.page";
import { JoinedPending } from "./-joined.pending";

/** Setup for someone who joined a team that is already set up. */
export const Route = createFileRoute("/auth/joined")({
  staticData: {
    appFrame: APP_FRAME_SCOPE.none,
    pendingText: "request-locale",
  },
  beforeLoad: ({ context }) => {
    const organizationId = context.session?.activeOrganizationId;
    if (!context.user || !organizationId) {
      redirect({ to: "/auth", replace: true, throw: true });
      return panic("TanStack Router did not throw the sign-in redirect.");
    }
    return { organizationId, userId: context.user.id };
  },
  // What the firm has set up is shown, never needed: a failed read leaves it
  // out and the page reports it.
  loader: async ({ context: { organizationId, queryClient, userId } }) => {
    const onError = (error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "auth.joined.loader:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/auth/joined",
        },
      });
    };
    await Promise.all([
      prefetchRouteQuery(
        queryClient,
        aiAvailabilityOptions({ organizationId, userId }),
        onError,
      ),
      prefetchRouteQuery(
        queryClient,
        organizationSettingsOptions({ organizationId, userId }),
        onError,
      ),
    ]);
  },
  head: () => ({
    meta: [{ title: pageTitle("onboarding.appsTitle") }],
  }),
  component: JoinedPage,
  pendingComponent: JoinedPending,
});
