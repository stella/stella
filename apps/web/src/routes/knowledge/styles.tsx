import { createFileRoute } from "@tanstack/react-router";

import { isInternalMemberRole } from "@stll/permissions";

import { documentDesignsOptions } from "@/features/style-sets/document-design-queries";
import { styleSetsOptions } from "@/features/style-sets/style-set-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { roleOptions } from "@/lib/auth-queries";
import { pageTitle } from "@/lib/page-title";
import {
  ensureRouteQueryData,
  prefetchRouteQuery,
  settlePageParts,
} from "@/lib/react-query";
import { routePresentation } from "@/routes/-route-presentation";
import { StyleSetsPage } from "@/routes/knowledge/-member/styles.page";
import { StyleSetsPending } from "@/routes/knowledge/-member/styles.pending";

export const Route = createFileRoute("/knowledge/styles")({
  loader: async ({ context }) => {
    // Readable without an account: nothing is loaded before the section
    // knows who is visiting.
    if (context.user === undefined) {
      return;
    }
    const { activeOrganizationId: organizationId, id: userId } = context.user;
    const onPrefetchError = (error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "knowledge.styles.loader.onPrefetchError:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/knowledge/styles",
        },
      });
    };

    // Saved designs lead the page, so they arrive with the styles under them.
    const readDesigns = async () => {
      const role = await ensureRouteQueryData(context.queryClient, roleOptions);
      if (isInternalMemberRole(role)) {
        await prefetchRouteQuery(
          context.queryClient,
          documentDesignsOptions({ organizationId, userId }),
          onPrefetchError,
        );
      }
    };
    await settlePageParts(
      async () =>
        await Promise.all([
          prefetchRouteQuery(
            context.queryClient,
            styleSetsOptions(organizationId),
            onPrefetchError,
          ),
          readDesigns(),
        ]),
      onPrefetchError,
    );
  },
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "styleSets.compose.library",
      to: "/knowledge/styles",
    }),
  },
  head: () => ({ meta: [{ title: pageTitle("styleSets.compose.library") }] }),
  component: StyleSetsPage,
  pendingComponent: StyleSetsPending,
});
