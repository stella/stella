import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { libraryEditionOptions } from "@/features/library/library-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { pageTitle } from "@/lib/page-title";
import { prefetchRouteQuery } from "@/lib/react-query";
import { routePresentation } from "@/routes/-route-presentation";
import { LibraryReaderPage } from "@/routes/knowledge/-member/library-reader.page";
import { LibraryReaderPending } from "@/routes/knowledge/-member/library-reader.pending";

const libraryReaderSearchSchema = v.object({
  passage: v.fallback(v.optional(v.string()), undefined),
  section: v.fallback(v.optional(v.string()), undefined),
});

export const Route = createFileRoute("/knowledge/library_/$workId/$editionId")({
  validateSearch: libraryReaderSearchSchema,
  loader: ({ context, params }) => {
    if (context.user === undefined) {
      return;
    }
    const organizationId = context.user.activeOrganizationId;
    const onPrefetchError = (error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey:
          "knowledge.library-reader.loader.onPrefetchError:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/knowledge/library/$workId/$editionId",
        },
      });
    };

    detached(
      prefetchRouteQuery(
        context.queryClient,
        libraryEditionOptions(organizationId, params.editionId),
        onPrefetchError,
      ),
      "knowledge-library-reader.prefetch",
    );
  },
  staticData: {
    presentation: routePresentation({
      type: "knowledge-detail",
      detail: "library",
    }),
  },
  head: () => ({ meta: [{ title: pageTitle("internalLibrary.title") }] }),
  component: LibraryReaderPage,
  pendingComponent: LibraryReaderPending,
});
