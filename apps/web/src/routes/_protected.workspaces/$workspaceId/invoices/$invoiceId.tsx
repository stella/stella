import { createFileRoute } from "@tanstack/react-router";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { ensurePermissionGrant } from "@/lib/auth-queries";
import { loadRouteResource } from "@/lib/errors/route-resource";
import { ensureRouteQueryData } from "@/lib/react-query";
import { invoiceByIdOptions } from "@/lib/workspaces/queries/invoices";

import { InvoiceDetailPage } from "./-invoice-detail.page";
import { InvoiceDetailPending } from "./-invoice-detail.pending";

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/invoices/$invoiceId",
)({
  component: InvoiceDetailPage,
  pendingComponent: InvoiceDetailPending,
  loader: async ({ context, params }) => {
    // The parent route turns a member without the grant away.
    const grant = await ensurePermissionGrant({
      queryClient: context.queryClient,
      permissions: BILLING_MATTER_READ_PERMISSION,
    });
    if (grant === null) {
      return;
    }
    // Prime the invoice query the detail view suspends on so the fetch starts
    // during navigation instead of after the component mounts and suspends.
    await loadRouteResource({
      ids: [params.workspaceId, params.invoiceId],
      load: async () =>
        await ensureRouteQueryData(
          context.queryClient,
          invoiceByIdOptions(grant, {
            workspaceId: params.workspaceId,
            invoiceId: params.invoiceId,
          }),
        ),
    });
  },
  remountDeps: ({ params }) => [params.workspaceId, params.invoiceId],
});
