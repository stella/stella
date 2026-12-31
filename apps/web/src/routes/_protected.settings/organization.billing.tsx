import { createFileRoute, redirect } from "@tanstack/react-router";

import { isTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import { isBillingSettingsAccessible } from "@/lib/organization/billing-settings.logic";
import { numberSeriesOptions } from "@/lib/organization/number-series";
import { sellerProfilesOptions } from "@/lib/organization/seller-profiles";
import { vatRatesOptions } from "@/lib/organization/vat-rates";
import {
  ensureRouteQueryData,
  prefetchNonCriticalInfiniteQuery,
  prefetchRouteQuery,
  settlePageParts,
} from "@/lib/react-query";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { BillingSettingsPage } from "./-organization.billing.page";
import { BillingSettingsPending } from "./-organization.billing.pending";

const captureReadFailure =
  (fingerprintKey: `${string}:${string}`) => (error: unknown) =>
    getAnalytics().captureError(error, {
      fingerprintKey,
      scope: {
        type: "request",
        method: "GET",
        routeTemplate: "/_protected/settings/organization/billing",
      },
    });

export const Route = createFileRoute(
  "/_protected/settings/organization/billing",
)({
  staticData: {
    organizationSettingsAdmission: "time-billing",
    presentation: settingsPresentation("/settings/organization/billing"),
  },
  beforeLoad: async ({ context }) => {
    const role = await ensureRouteQueryData(context.queryClient, roleOptions);
    if (
      !isBillingSettingsAccessible({
        previewEnabled: await isTimeBillingPreviewEnabled(context.queryClient, {
          userId: context.user.id,
          organizationId: context.user.activeOrganizationId,
        }),
        role,
      })
    ) {
      redirect({
        to: "/settings/organization/members",
        replace: true,
        throw: true,
      });
    }
  },
  loader: async ({ context }) => {
    const { activeOrganizationId: organizationId, id: userId } = context.user;
    // The cards stand one under another, each as long as its list, so they
    // arrive together. Each still draws its own loading and its own refusal.
    await settlePageParts(
      async () =>
        await Promise.all([
          prefetchNonCriticalInfiniteQuery(
            context.queryClient,
            sellerProfilesOptions(organizationId),
            captureReadFailure("admin.seller-profiles.loader:failure"),
          ),
          prefetchNonCriticalInfiniteQuery(
            context.queryClient,
            vatRatesOptions(organizationId),
            captureReadFailure("admin.vat-rates.loader:failure"),
          ),
          prefetchNonCriticalInfiniteQuery(
            context.queryClient,
            numberSeriesOptions(organizationId),
            captureReadFailure("admin.number-series.loader:failure"),
          ),
          prefetchRouteQuery(
            context.queryClient,
            organizationSettingsOptions({ organizationId, userId }),
            captureReadFailure("admin.time-policy.loader:failure"),
          ),
        ]),
      captureReadFailure("admin.billing.loader:failure"),
    );
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/billing") }],
  }),
  component: BillingSettingsPage,
  pendingComponent: BillingSettingsPending,
});
