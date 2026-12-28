import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { NUMBER_SERIES_DOCUMENT_TYPES } from "@stll/api-contract/billing";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { isTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  ensureMemberPermission,
  ensurePermissionGrant,
} from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { prefetchNonCriticalInfiniteQuery } from "@/lib/react-query";
import {
  INVOICES_PAGE_SIZE,
  invoicesInfiniteOptions,
} from "@/lib/workspaces/queries/invoices";
import { routeSearchSchema } from "@/route-search-params";
import { routePresentation } from "@/routes/-route-presentation";

import { InvoicesPage } from "./-invoices.page";
import { InvoicesPending } from "./-invoices.pending";

const searchSchema = routeSearchSchema({
  documentType: v.optional(v.picklist(NUMBER_SERIES_DOCUMENT_TYPES)),
  /** Opens the form for a new advance invoice. */
  advance: v.optional(v.literal("new")),
});

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/invoices",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "common.invoices",
      to: "/workspaces/$workspaceId/invoices",
    }),
  },
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => ({
    documentType: search.documentType ?? null,
  }),
  beforeLoad: async ({ context, params }) => {
    if (
      !(await ensureMemberPermission({
        queryClient: context.queryClient,
        permissions: BILLING_MATTER_READ_PERMISSION,
      })) ||
      !(await isTimeBillingRouteEnabled(context.queryClient, {
        userId: context.user.id,
        organizationId: context.user.activeOrganizationId,
      }))
    ) {
      throw redirect({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: params.workspaceId },
      });
    }
  },
  loader: async ({ context, params, deps, location }) => {
    // Only prefetch the invoice list on the index view; detail and new-invoice
    // child routes render <Outlet /> without mounting InvoicesList.
    const isListRoute =
      location.pathname.endsWith("/invoices") ||
      location.pathname.endsWith("/invoices/");
    if (!isListRoute) {
      return;
    }
    const grant = await ensurePermissionGrant({
      queryClient: context.queryClient,
      permissions: BILLING_MATTER_READ_PERMISSION,
    });
    if (grant === null) {
      return;
    }
    // The page leads with every invoice's outstanding amount, whichever type
    // the list below is filtered to.
    for (const documentType of new Set([null, deps.documentType])) {
      detached(
        prefetchNonCriticalInfiniteQuery(
          context.queryClient,
          invoicesInfiniteOptions(grant, {
            workspaceId: params.workspaceId,
            limit: INVOICES_PAGE_SIZE,
            documentType,
          }),
          (error: unknown) => {
            getAnalytics().captureError(error, {
              fingerprintKey: "workspaces.workspaceId.invoices.loader:failure",
              scope: {
                type: "request",
                method: "GET",
                routeTemplate: "/_protected/workspaces/$workspaceId/invoices",
              },
            });
          },
        ),
        "invoices.prefetch",
      );
    }
  },
  component: InvoicesPage,
  pendingComponent: InvoicesPending,
});
