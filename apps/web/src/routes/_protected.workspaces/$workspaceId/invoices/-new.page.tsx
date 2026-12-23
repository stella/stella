import { useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";

import { InvoiceComposer } from "@/components/billing/invoice-composer";
import { invoicePrefillOptions } from "@/lib/workspaces/queries/invoices";
import { usePendingApprovalCount } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/new-invoice-loader";

import { NewInvoiceBackIcon, NewInvoiceShell } from "./-new.pending";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/invoices/new",
);

export function NewInvoicePage() {
  const t = useTranslations();
  const workspaceId = routeApi.useParams({ select: (p) => p.workspaceId });
  const grant = routeApi.useRouteContext({
    select: (context) => context.prefillGrant,
  });
  const { data: prefill } = useSuspenseQuery(
    invoicePrefillOptions(grant, { workspaceId }),
  );
  const pendingApprovalCount = usePendingApprovalCount(workspaceId);
  return (
    <NewInvoiceShell
      back={
        <Button
          aria-label={t("common.back")}
          render={
            <Link
              params={{ workspaceId }}
              to="/workspaces/$workspaceId/invoices"
            />
          }
          size="icon"
          variant="ghost"
        >
          <NewInvoiceBackIcon />
        </Button>
      }
    >
      <ScrollArea className="flex-1">
        {/* Keyed so another matter starts from its own selection. */}
        <InvoiceComposer
          grant={grant}
          key={workspaceId}
          prefill={prefill}
          pendingApprovalCount={pendingApprovalCount}
          workspaceId={workspaceId}
        />
      </ScrollArea>
    </NewInvoiceShell>
  );
}
