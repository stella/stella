import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { NUMBER_SERIES_DOCUMENT_TYPES } from "@stll/api-contract";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import { isTimeBillingRouteEnabled } from "@/hooks/use-time-billing-preview";
import { ensureMemberPermission } from "@/lib/auth-queries";
import { routeSearchSchema } from "@/route-search-params";

import { InvoicesPage } from "./-invoices.page";
import { InvoicesPending } from "./-invoices.pending";

const searchSchema = routeSearchSchema({
  documentType: v.optional(v.picklist(NUMBER_SERIES_DOCUMENT_TYPES)),
});

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/invoices",
)({
  validateSearch: searchSchema,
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
  component: InvoicesPage,
  pendingComponent: InvoicesPending,
});
