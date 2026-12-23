import { createFileRoute, redirect } from "@tanstack/react-router";

import { ensurePermissionGrant } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/permissions/permission-grant";
import { ensureRouteQueryData } from "@/lib/react-query";
import { invoicePrefillOptions } from "@/lib/workspaces/queries/invoices";
import { prefetchPendingApprovals } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/new-invoice-loader";

import { NewInvoicePage } from "./-new.page";
import { NewInvoicePending } from "./-new.pending";

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/invoices/new",
)({
  beforeLoad: async ({ context, params }) => {
    const prefillGrant = await ensurePermissionGrant({
      queryClient: context.queryClient,
      permissions: INVOICE_PREFILL_PERMISSION,
    });
    if (prefillGrant === null) {
      throw redirect({
        to: "/workspaces/$workspaceId/invoices",
        params: { workspaceId: params.workspaceId },
      });
    }
    return { prefillGrant };
  },
  loader: async ({ context, params }) => {
    // A hint only: never awaited, so a failed count cannot block the route.
    detached(
      prefetchPendingApprovals({
        queryClient: context.queryClient,
        userId: context.user.id,
        workspaceId: params.workspaceId,
      }),
      "invoice-composer.prefetch-pending-approvals",
    );
    await ensureRouteQueryData(
      context.queryClient,
      invoicePrefillOptions(context.prefillGrant, {
        workspaceId: params.workspaceId,
      }),
    );
  },
  pendingComponent: NewInvoicePending,
  component: NewInvoicePage,
});
