import { useState } from "react";

import {
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { getRouteApi, Link, Navigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { ScrollArea } from "@stll/ui/scroll-area";

import {
  InvoiceComposer,
  PrefillReadProblem,
  useWorkBeingSaved,
} from "@/components/billing/invoice-composer";
import { InvoiceComposerSkeleton } from "@/components/billing/invoice-composer.pending";
import { PageBackBar } from "@/components/page-back";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import type { InvoicePrefillGrant } from "@/lib/organization/permissions/permission-grant";
import { invoicePrefillOptions } from "@/lib/workspaces/queries/invoices";
import { usePendingApprovalCount } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/new-invoice-loader";
import { PermissionGate } from "@/routes/_protected.workspaces/$workspaceId/-components/permission-gate";

import { NewInvoiceShell } from "./-new.pending";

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

type NewInvoiceProps = {
  grant: InvoicePrefillGrant;
  workspaceId: string;
};

const NewInvoice = ({ grant, workspaceId }: NewInvoiceProps) => {
  const t = useTranslations();
  const query = useQuery(invoicePrefillOptions(grant, { workspaceId }));
  return (
    <NewInvoiceShell
      bar={
        <PageBackBar
          back={{
            label: t("common.back"),
            link: (
              <Link
                params={{ workspaceId }}
                to="/workspaces/$workspaceId/invoices"
              />
            ),
          }}
          title={t("billing.invoiceComposer.title")}
        />
      }
    >
      <ScrollArea className="flex-1">
        {query.data === undefined ? (
          <FirstRead query={query} />
        ) : (
          <NewInvoiceComposer grant={grant} workspaceId={workspaceId} />
        )}
      </ScrollArea>
    </NewInvoiceShell>
  );
};

/** Before any work was read: the wait for it, or why there is none. */
const FirstRead = ({
  query,
}: {
  query: Pick<UseQueryResult, "error" | "fetchStatus" | "refetch">;
}) =>
  query.fetchStatus === "fetching" ? (
    <InvoiceComposerSkeleton />
  ) : (
    <div className="mx-auto w-full max-w-5xl px-1 py-4 sm:px-3">
      <PrefillReadProblem query={query} />
    </div>
  );

const NewInvoiceComposer = ({ grant, workspaceId }: NewInvoiceProps) => {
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
  const { work, onSaveProgress, refusal, readFailed } = useWorkBeingSaved({
    query,
    queryKey: options.queryKey,
  });
  const readProblem =
    readFailed || (opening && fetchStatus !== "fetching") ? (
      <PrefillReadProblem query={query} />
    ) : null;
  const pendingApprovalCount = usePendingApprovalCount(workspaceId);
  return (
    <>
      {readProblem}
      {opening && readProblem === null && <InvoiceComposerSkeleton />}
      {!opening && (
        <InvoiceComposer
          activityGrant={grant}
          grant={grant}
          onSaveProgress={onSaveProgress}
          refusal={refusal}
          prefill={work}
          pendingApprovalCount={pendingApprovalCount}
          workspaceId={workspaceId}
        />
      )}
    </>
  );
};
