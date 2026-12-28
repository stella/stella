import { createFileRoute } from "@tanstack/react-router";

import {
  LIBRARY_OPENING_WORKS,
  libraryCountsOptions,
  libraryWorksOptions,
} from "@/features/library/library-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { pageTitle } from "@/lib/page-title";
import {
  prefetchNonCriticalInfiniteQuery,
  prefetchRouteQuery,
} from "@/lib/react-query";
import { routePresentation } from "@/routes/-route-presentation";
import { LibraryPage } from "@/routes/knowledge/-member/library.page";
import { LibraryPending } from "@/routes/knowledge/-member/library.pending";

export const Route = createFileRoute("/knowledge/library")({
  loader: ({ context }) => {
    if (context.user === undefined) {
      return;
    }
    const organizationId = context.user.activeOrganizationId;
    const onPrefetchError = (error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "knowledge.library.loader.onPrefetchError:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/knowledge/library",
        },
      });
    };

    detached(
      prefetchNonCriticalInfiniteQuery(
        context.queryClient,
        libraryWorksOptions(organizationId, LIBRARY_OPENING_WORKS),
        onPrefetchError,
      ),
      "knowledge-library.prefetch",
    );
    detached(
      prefetchRouteQuery(
        context.queryClient,
        libraryCountsOptions(organizationId),
        onPrefetchError,
      ),
      "knowledge-library.prefetch-counts",
    );
  },
  staticData: {
    presentation: routePresentation({ type: "inherit" }),
  },
  head: () => ({ meta: [{ title: pageTitle("internalLibrary.title") }] }),
  component: LibraryPage,
  pendingComponent: LibraryPending,
});
