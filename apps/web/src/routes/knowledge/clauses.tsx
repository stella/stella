import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { knowledgeItemLinkSchema } from "@stll/api-contract/domain-schemas";

import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import {
  clauseCategoriesOptions,
  clauseListOptions,
} from "@/lib/knowledge/queries";
import { pageTitle } from "@/lib/page-title";
import {
  prefetchNonCriticalInfiniteQuery,
  prefetchRouteQuery,
} from "@/lib/react-query";
import { routeSearchSchema } from "@/route-search-params";
import { routePresentation } from "@/routes/-route-presentation";
import { ClausesPage } from "@/routes/knowledge/-member/clauses.page";
import { ClausesPending } from "@/routes/knowledge/-member/clauses.pending";

const searchSchema = routeSearchSchema({
  /** A clause to open on load, or `new` to start one. */
  clause: v.fallback(v.optional(knowledgeItemLinkSchema), undefined),
});

export const Route = createFileRoute("/knowledge/clauses")({
  validateSearch: searchSchema,
  loader: ({ context }) => {
    // Readable without an account: nothing is loaded before the section
    // knows who is visiting.
    if (context.user === undefined) {
      return;
    }
    const organizationId = context.user.activeOrganizationId;
    const onPrefetchError = (error: unknown) => {
      getAnalytics().captureError(error, {
        fingerprintKey: "knowledge.clauses.loader.onPrefetchError:failure",
        scope: {
          type: "request",
          method: "GET",
          routeTemplate: "/knowledge/clauses",
        },
      });
    };

    detached(
      Promise.all([
        prefetchRouteQuery(
          context.queryClient,
          clauseCategoriesOptions(organizationId),
          onPrefetchError,
        ),
        prefetchNonCriticalInfiniteQuery(
          context.queryClient,
          clauseListOptions(organizationId, { categoryId: null, search: "" }),
          onPrefetchError,
        ),
      ]),
      "knowledge-clauses.prefetch",
    );
  },
  staticData: {
    presentation: routePresentation({
      type: "knowledge-detail",
      detail: "clauses",
    }),
  },
  head: () => ({ meta: [{ title: pageTitle("common.clauses") }] }),
  component: ClausesPage,
  pendingComponent: ClausesPending,
});
