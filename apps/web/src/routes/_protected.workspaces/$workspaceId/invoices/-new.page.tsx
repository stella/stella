import { useState } from "react";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, Link, Navigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";

import {
  InvoiceComposer,
  PrefillReadProblem,
  useWorkBeingSaved,
} from "@/components/billing/invoice-composer";
import { InvoiceComposerSkeleton } from "@/components/billing/invoice-composer.pending";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import type { InvoicePrefillGrant } from "@/lib/organization/permissions/permission-grant";
import { invoicePrefillOptions } from "@/lib/workspaces/queries/invoices";
import { usePendingApprovalCount } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/new-invoice-loader";
import { PermissionGate } from "@/routes/_protected.workspaces/$workspaceId/-components/permission-gate";

import { NewInvoiceBackIcon, NewInvoiceShell } from "./-new.pending";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/invoices/new",
);

export function NewInvoicePage() {
  const workspaceId = routeApi.useParams({ select: (p) => p.workspaceId });
  return (
    <PermissionGate
      denied={
        <Navigate
          params={{ workspaceId }}
          replace
          to="/workspaces/$workspaceId/invoices"
        />
      }
      pending={null}
      permissions={INVOICE_PREFILL_PERMISSION}
    >
      {(grant) => (
        // Keyed so another matter starts from its own read and selection.
        <NewInvoice grant={grant} key={workspaceId} workspaceId={workspaceId} />
      )}
    </PermissionGate>
  );
}

const NewInvoice = ({
  grant,
  workspaceId,
}: {
  grant: InvoicePrefillGrant;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const options = invoicePrefillOptions(grant, { workspaceId });
  const query = useSuspenseQuery(options);
  const answers = useQueryClient().getQueryState(
    options.queryKey,
  )?.dataUpdateCount;
  // An answer from an earlier visit is not the work to open on: the read under
  // way may add to it, and that would count as work that arrived later.
  // Answers are counted: two can arrive in the same millisecond.
  const [earlierAnswers] = useState(() => (query.isStale ? answers : null));
  const { fetchStatus } = query;
  const opening = answers === earlierAnswers;
  const { work, onSavingChange } = useWorkBeingSaved(query.data);
  const readProblem =
    query.isError || (opening && fetchStatus !== "fetching") ? (
      <PrefillReadProblem query={query} />
    ) : null;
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
        {readProblem}
        {opening && readProblem === null && <InvoiceComposerSkeleton />}
        {!opening && (
          <InvoiceComposer
            grant={grant}
            onSavingChange={onSavingChange}
            prefill={work}
            pendingApprovalCount={pendingApprovalCount}
            workspaceId={workspaceId}
          />
        )}
      </ScrollArea>
    </NewInvoiceShell>
  );
};
