import { Suspense, useState } from "react";
import type { ReactNode } from "react";

import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import {
  getRouteApi,
  Link,
  Navigate,
  Outlet,
  useMatch,
  useNavigate,
} from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { NUMBER_SERIES_DOCUMENT_TYPES } from "@stll/api-contract";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { Button } from "@stll/ui/button";
import { PlusIcon } from "@stll/ui/icons";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TableRow } from "@stll/ui/table";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  INVOICE_DOCUMENT_TYPE_LABELS,
  type InvoiceDocumentType,
} from "@/components/billing/invoice-document-type";
import { CollectionEmpty } from "@/components/collection-empty";
import { EmptyScreen } from "@/components/empty-screen";
import { InvoicesPreview } from "@/components/empty-screen-scenes";
import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { detached } from "@/lib/detached";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import {
  INVOICES_PAGE_SIZE,
  invoicesInfiniteOptions,
} from "@/lib/workspaces/queries/invoices";
import { AdvanceInvoiceDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/advance-invoice-dialog";
import { InvoiceExportMenu } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-export-menu";
import { isPartiallyPaid } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-payments.logic";
import {
  InvoiceDocumentTypeBadge,
  InvoiceStatusBadge,
} from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-status-badge";
import { PermissionGate } from "@/routes/_protected.workspaces/$workspaceId/-components/permission-gate";

import {
  INVOICE_COLUMNS,
  InvoiceCell,
  InvoicesShell,
  InvoicesTableShell,
  InvoicesTableSkeleton,
} from "./-invoices.pending";

const routeApi = getRouteApi("/_protected/workspaces/$workspaceId/invoices");

export function InvoicesPage() {
  const workspaceId = routeApi.useParams({
    select: (p) => p.workspaceId,
  });
  const invoiceDetailMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId/invoices/$invoiceId",
    shouldThrow: false,
  });
  const newInvoiceMatch = useMatch({
    from: "/_protected/workspaces/$workspaceId/invoices/new",
    shouldThrow: false,
  });

  if (invoiceDetailMatch || newInvoiceMatch) {
    return <Outlet />;
  }

  return (
    <PermissionGate
      denied={
        <Navigate
          params={{ workspaceId }}
          replace
          to="/workspaces/$workspaceId"
        />
      }
      pending={<InvoicesTableSkeleton />}
      permissions={BILLING_MATTER_READ_PERMISSION}
    >
      {(grant) => <InvoiceListPage grant={grant} workspaceId={workspaceId} />}
    </PermissionGate>
  );
}

const InvoiceListPage = ({
  grant,
  workspaceId,
}: {
  grant: BillingReadGrant;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const prefillAccess = usePermissionGrant(INVOICE_PREFILL_PERMISSION);
  const canCreateInvoice = prefillAccess.type === "granted";
  const createDisabledReason = {
    granted: undefined,
    pending: t("common.loading"),
    denied: t("errors.api.forbidden"),
  }[prefillAccess.type];
  const documentType = routeApi.useSearch({
    select: (search) => search.documentType ?? null,
  });
  const navigate = useNavigate();
  const [advanceOpen, setAdvanceOpen] = useState(false);
  const changeDocumentType = (next: InvoiceDocumentType | null) =>
    detached(
      navigate({
        to: "/workspaces/$workspaceId/invoices",
        params: { workspaceId },
        search: next === null ? {} : { documentType: next },
      }),
      "invoices.filter-document-type",
    );

  return (
    <InvoicesShell
      actions={
        <>
          <DocumentTypeFilter
            onChange={changeDocumentType}
            value={documentType}
          />
          <InvoiceExportMenu grant={grant} workspaceId={workspaceId} />
          {canCreateInvoice && (
            <Button
              onClick={() => setAdvanceOpen(true)}
              size="sm"
              variant="ghost"
            >
              <PlusIcon className="size-4" />
              {t("billing.invoices.newAdvance")}
            </Button>
          )}
          {canCreateInvoice && (
            <Button
              render={
                <Link
                  params={{ workspaceId }}
                  to="/workspaces/$workspaceId/invoices/new"
                />
              }
              size="sm"
              variant="default"
            >
              <PlusIcon className="size-4" />
              {t("billing.invoices.createInvoice")}
            </Button>
          )}
        </>
      }
    >
      <Suspense fallback={<InvoicesTableSkeleton />}>
        <InvoicesList
          createDisabledReason={createDisabledReason}
          documentType={documentType}
          grant={grant}
          onClearFilter={() => changeDocumentType(null)}
          workspaceId={workspaceId}
        />
      </Suspense>
      {prefillAccess.type === "granted" && (
        <AdvanceInvoiceDialog
          grant={prefillAccess.grant}
          onOpenChange={setAdvanceOpen}
          open={advanceOpen}
          workspaceId={workspaceId}
        />
      )}
    </InvoicesShell>
  );
};

const ALL_DOCUMENTS = "all";

const DocumentTypeFilter = ({
  value,
  onChange,
}: {
  value: InvoiceDocumentType | null;
  onChange: (documentType: InvoiceDocumentType | null) => void;
}) => {
  const t = useTranslations();
  return (
    <Select
      onValueChange={(selected) =>
        onChange(
          NUMBER_SERIES_DOCUMENT_TYPES.find((type) => type === selected) ??
            null,
        )
      }
      value={value ?? ALL_DOCUMENTS}
    >
      <SelectTrigger
        aria-label={t("billing.numberSeries.documentType")}
        size="sm"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value={ALL_DOCUMENTS}>
          {t("billing.invoices.allDocuments")}
        </SelectItem>
        {NUMBER_SERIES_DOCUMENT_TYPES.map((type) => (
          <SelectItem key={type} value={type}>
            {t(INVOICE_DOCUMENT_TYPE_LABELS[type])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

type InvoiceListItem = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoicesInfiniteOptions>["queryFn"]>>
>["items"][number];

const InvoicesList = ({
  createDisabledReason,
  grant,
  onClearFilter,
  workspaceId,
  documentType,
}: {
  createDisabledReason: string | undefined;
  onClearFilter: () => void;
  grant: BillingReadGrant;
  workspaceId: string;
  documentType: InvoiceDocumentType | null;
}) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const cells: Record<
    (typeof INVOICE_COLUMNS)[number]["id"],
    (invoice: InvoiceListItem) => ReactNode
  > = {
    invoiceNumber: (invoice) => (
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">
          {invoice.invoiceNumber ?? t("billing.invoices.statuses.draft")}
        </span>
        <InvoiceDocumentTypeBadge documentType={invoice.documentType} />
        {invoice.originalInvoiceNumber !== null && (
          <span className="text-muted-foreground text-xs">
            {t("billing.invoices.creditFor", {
              invoiceNumber: invoice.originalInvoiceNumber,
            })}
          </span>
        )}
      </span>
    ),
    status: (invoice) => (
      <InvoiceStatusBadge
        partiallyPaid={isPartiallyPaid(invoice)}
        settlement={invoice.settlement}
        status={invoice.status}
      />
    ),
    invoiceDate: (invoice) => invoice.invoiceDate,
    dueDate: (invoice) => invoice.dueDate ?? "—",
    totalAmount: (invoice) =>
      formatCurrencyAmount(invoice.matterShare, invoice.currency),
    reference: (invoice) => invoice.reference ?? "—",
  };
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useSuspenseInfiniteQuery(
      invoicesInfiniteOptions(grant, {
        workspaceId,
        limit: INVOICES_PAGE_SIZE,
        documentType,
      }),
    );
  const invoices = data.pages.flatMap((page) => page.items);

  if (invoices.length === 0) {
    return (
      <CollectionEmpty
        elsewhere={null}
        filters={{
          active: documentType !== null,
          onClear: onClearFilter,
          resultsAfterClear: "unknown",
        }}
        layout="page"
        noRecords={
          <EmptyScreen
            description={t("billing.invoices.emptyDescription")}
            disabledReason={createDisabledReason}
            icon={PlusIcon}
            label={t("billing.invoices.createInvoice")}
            onClick={() =>
              detached(
                navigate({
                  to: "/workspaces/$workspaceId/invoices/new",
                  params: { workspaceId },
                }),
                "invoices.create-first",
              )
            }
            preview={<InvoicesPreview />}
          />
        }
        search={null}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <InvoicesTableShell>
        {invoices.map((invoice) => (
          <TableRow
            className="cursor-pointer"
            key={invoice.id}
            onClick={() => {
              detached(
                navigate({
                  to: "/workspaces/$workspaceId/invoices/$invoiceId",
                  params: {
                    workspaceId,
                    invoiceId: invoice.id,
                  },
                }),
                "invoices.navigate",
              );
            }}
          >
            {INVOICE_COLUMNS.map((column) => (
              <InvoiceCell column={column} key={column.id}>
                {cells[column.id](invoice)}
              </InvoiceCell>
            ))}
          </TableRow>
        ))}
      </InvoicesTableShell>
      {hasNextPage && (
        <div className="flex justify-center">
          <Button
            disabled={isFetchingNextPage}
            disabledReason={t("common.loading")}
            onClick={() => {
              detached(fetchNextPage(), "invoices.fetch-next-page");
            }}
            size="sm"
            variant="ghost"
          >
            {t("common.loadMore")}
          </Button>
        </div>
      )}
    </div>
  );
};
