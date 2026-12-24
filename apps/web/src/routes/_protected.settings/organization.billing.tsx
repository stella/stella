import { createFileRoute, redirect } from "@tanstack/react-router";

import { isTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import { isBillingSettingsAccessible } from "@/lib/organization/billing-settings.logic";
import { vatRatesOptions } from "@/lib/organization/vat-rates";
import { pageTitle } from "@/lib/page-title";
import {
  ensureRouteQueryData,
  prefetchNonCriticalInfiniteQuery,
} from "@/lib/react-query";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { routePresentation } from "@/routes/-route-presentation";

import { BillingSettingsPage } from "./-organization.billing.page";
import { BillingSettingsPending } from "./-organization.billing.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/billing",
)({
  staticData: {
    organizationSettingsAdmission: "time-billing",
    presentation: routePresentation({
      type: "label",
      labelKey: "admin.timeAndBilling",
      to: "/settings/organization/billing",
    }),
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
    // The VAT rates start with the route, not after their card mounts. A
    // failure stays in the query, so the card shows its own refusal and retry.
    await Promise.all([
      prefetchNonCriticalInfiniteQuery(
        context.queryClient,
        vatRatesOptions(context.user.activeOrganizationId),
        (error) =>
          getAnalytics().captureError(error, {
            fingerprintKey: "admin.vat-rates.loader:failure",
            scope: {
              type: "request",
              method: "GET",
              routeTemplate: "/_protected/settings/organization/billing",
            },
          }),
      ),
      ensureRouteQueryData(
        context.queryClient,
        organizationSettingsOptions({
          organizationId: context.user.activeOrganizationId,
          userId: context.user.id,
        }),
      ),
    ]);
  },
  head: () => ({ meta: [{ title: pageTitle("admin.timeAndBilling") }] }),
  component: BillingSettingsPage,
  pendingComponent: BillingSettingsPending,
});
