import { createFileRoute, redirect } from "@tanstack/react-router";

import { getAnalytics } from "@/lib/analytics/provider";
import {
  ensureMemberPermission,
  ensurePermissionGrant,
} from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import { prefetchRouteQuery } from "@/lib/react-query";
import { invoicePrefillOptions } from "@/lib/workspaces/queries/invoices";
import { prefetchPendingApprovals } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/new-invoice-loader";

import { NewInvoicePage } from "./-new.page";
import { NewInvoicePending } from "./-new.pending";

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/invoices/new",
)({
  beforeLoad: async ({ context, params }) => {
    if (
      !(await ensureMemberPermission({
        queryClient: context.queryClient,
        permissions: INVOICE_PREFILL_PERMISSION,
      }))
    ) {
      redirect({
        to: "/workspaces/$workspaceId/invoices",
        params: { workspaceId: params.workspaceId },
        throw: true,
      });
    }
  },
  loader: async ({ context, params }) => {
    const grant = await ensurePermissionGrant({
      queryClient: context.queryClient,
      permissions: INVOICE_PREFILL_PERMISSION,
    });
    if (grant === null) {
      return;
    }
    // A hint only: never awaited, so a failed count cannot block the route.
    detached(
      prefetchPendingApprovals({
        queryClient: context.queryClient,
        userId: context.user.id,
        workspaceId: params.workspaceId,
      }),
      "invoice-composer.prefetch-pending-approvals",
    );
    await prefetchRouteQuery(
      context.queryClient,
      invoicePrefillOptions(grant, {
        workspaceId: params.workspaceId,
      }),
      // The page itself says that the work could not be read.
      (error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "workspaces.workspaceId.invoices.new.loader:failure",
          scope: {
            type: "request",
            method: "GET",
            routeTemplate: "/_protected/workspaces/$workspaceId/invoices/new",
          },
        });
      },
    );
  },
  pendingComponent: NewInvoicePending,
  component: NewInvoicePage,
});
