import { createFileRoute } from "@tanstack/react-router";

import { getAnalytics } from "@/lib/analytics/provider";
import { aiConfigOptions } from "@/lib/organization/ai-config-queries";
import { ensureRouteQueryData, prefetchRouteQuery } from "@/lib/react-query";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import {
  settingsPageTitle,
  settingsPresentation,
} from "@/routes/_protected.settings/-components/settings-shell/settings-presentation";

import { AIConfigPage } from "./-organization.models.page";
import { AIConfigPending } from "./-organization.models.pending";

export const Route = createFileRoute(
  "/_protected/settings/organization/models",
)({
  staticData: {
    presentation: settingsPresentation("/settings/organization/models"),
  },
  // The provider settings and the organization settings behind the
  // instructions and toggle cards render complete on the first paint, so no
  // card moves when its data arrives. A failed organization-settings read
  // leaves each card its own retry.
  loader: async ({ context }) => {
    await Promise.all([
      ensureRouteQueryData(
        context.queryClient,
        aiConfigOptions({ organizationId: context.user.activeOrganizationId }),
      ),
      prefetchRouteQuery(
        context.queryClient,
        organizationSettingsOptions({
          organizationId: context.user.activeOrganizationId,
          userId: context.user.id,
        }),
        (error) => {
          getAnalytics().captureError(error, {
            fingerprintKey: "admin.ai.loader:failure",
            scope: {
              type: "request",
              method: "GET",
              routeTemplate: "/_protected/settings/organization/models",
            },
          });
        },
      ),
    ]);
  },
  head: () => ({
    meta: [{ title: settingsPageTitle("/settings/organization/models") }],
  }),
  component: AIConfigPage,
  pendingComponent: AIConfigPending,
});
