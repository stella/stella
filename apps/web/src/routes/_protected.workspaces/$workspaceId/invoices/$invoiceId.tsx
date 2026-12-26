import { createFileRoute } from "@tanstack/react-router";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { ensurePermissionGrant } from "@/lib/auth-queries";
import { preloadRouteResource } from "@/lib/errors/route-resource";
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
    // A read that failed otherwise is said by the page itself.
    await preloadRouteResource({
      fingerprintKey:
        "workspaces.workspaceId.invoices.invoiceId.loader:failure",
      routeTemplate: "/_protected/workspaces/$workspaceId/invoices/$invoiceId",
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
