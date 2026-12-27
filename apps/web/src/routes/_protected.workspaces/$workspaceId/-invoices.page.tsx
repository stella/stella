import type { ReactNode } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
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
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { PlusIcon } from "@stll/ui/icons";
import { ListSurface } from "@stll/ui/list-shell";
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
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import {
  INVOICE_DOCUMENT_TYPE_LABELS,
  type InvoiceDocumentType,
} from "@/components/billing/invoice-document-type";
import { CollectionEmpty } from "@/components/collection-empty";
import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { EmptyScreen } from "@/components/empty-screen";
import { InvoicesPreview } from "@/components/empty-screen-scenes";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useDayReading } from "@/lib/organization/day-reading";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  INVOICES_PAGE_SIZE,
  invoicesInfiniteOptions,
} from "@/lib/workspaces/queries/invoices";
import { AdvanceInvoiceDialog } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/advance-invoice-dialog";
import { InvoiceExportMenu } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-export-menu";
import { isPartiallyPaid } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-payments.logic";
import { InvoiceStatusText } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/invoice-status-badge";
import { PermissionGate } from "@/routes/_protected.workspaces/$workspaceId/-components/permission-gate";

import {
  BillingLead,
  BillingListFooter,
} from "./-components/billing/billing-page.pending";
import {
  isOverdue,
  matterOutstanding,
} from "./-components/billing/matter-outstanding.logic";
import {
  INVOICE_COLUMNS,
  InvoiceCell,
  InvoicesBodySkeleton,
  InvoicesPending,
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
      pending={<InvoicesPending />}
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
  const navigate = routeApi.useNavigate();
  const advanceOpen =
    routeApi.useSearch({ select: (search) => search.advance }) === "new";
  const setAdvanceOpen = (open: boolean) =>
    detached(
      navigate({
        to: "/workspaces/$workspaceId/invoices",
        params: { workspaceId },
        search: (previous) => ({
          documentType: previous.documentType,
          advance: open ? "new" : undefined,
        }),
      }),
      "invoices.new-advance",
    );
  const changeDocumentType = (next: InvoiceDocumentType | null) =>
    detached(
      navigate({
        to: "/workspaces/$workspaceId/invoices",
        params: { workspaceId },
        search: next === null ? {} : { documentType: next },
      }),
      "invoices.filter-document-type",
    );

  // A page without a single invoice offers the first one in its body, so the
  // row does not repeat the action.
  const everyInvoice = queryView(
    useInfiniteQuery(
      invoicesInfiniteOptions(grant, {
        workspaceId,
        limit: INVOICES_PAGE_SIZE,
        documentType: null,
      }),
    ),
    {
      isEmpty: ({ pages }) => pages.every((page) => page.items.length === 0),
    },
  );

  return (
    <InvoicesShell
      actions={
        <InvoiceExportMenu
          emphasis="quiet"
          grant={grant}
          workspaceId={workspaceId}
        />
      }
      create={
        canCreateInvoice &&
        everyInvoice.type !== "empty" && (
          <Button
            aria-label={t("billing.invoices.createInvoice")}
            render={
              <Link
                params={{ workspaceId }}
                to="/workspaces/$workspaceId/invoices/new"
              />
            }
            size="sm"
          >
            <CollectionCreateContent
              label={t("billing.invoices.createInvoice")}
            />
          </Button>
        )
      }
      viewSwitch={
        <DocumentTypeFilter
          onChange={changeDocumentType}
          value={documentType}
        />
      }
    >
      <InvoicesBody
        createDisabledReason={createDisabledReason}
        documentType={documentType}
        grant={grant}
        onClearFilter={() => changeDocumentType(null)}
        workspaceId={workspaceId}
      />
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
        className="w-auto max-w-56 min-w-0"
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

type InvoicesBodyProps = {
  createDisabledReason: string | undefined;
  documentType: InvoiceDocumentType | null;
  grant: BillingReadGrant;
  onClearFilter: () => void;
  workspaceId: string;
};

const InvoicesBody = ({ createDisabledReason, ...list }: InvoicesBodyProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const everyInvoice = useInfiniteQuery(
    invoicesInfiniteOptions(list.grant, {
      workspaceId: list.workspaceId,
      limit: INVOICES_PAGE_SIZE,
      documentType: null,
    }),
  );
  const { today } = useDayReading(Temporal.Now.timeZoneId());
  const view = queryView(everyInvoice);
  useQueryViewError(view, "InvoicesBody:query");
  if (everyInvoice.data === undefined) {
    return view.type === "pending" ? (
      <InvoicesBodySkeleton />
    ) : (
      <QueryViewFeedback view={view} />
    );
  }
  const { data, hasNextPage } = everyInvoice;
  const invoices = data.pages.flatMap((page) => page.items);

  if (invoices.length === 0) {
    return (
      <CollectionEmpty
        elsewhere={null}
        filters={null}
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
                  params: { workspaceId: list.workspaceId },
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

  const outstanding = matterOutstanding(invoices, {
    complete: !hasNextPage,
    today,
  });
  return (
    <>
      {outstanding.type === "known" && (
        <OutstandingLead
          amounts={outstanding.amounts}
          overdueAmounts={outstanding.overdueAmounts}
          overdueCount={outstanding.overdueCount}
        />
      )}
      <InvoicesList {...list} today={today} />
    </>
  );
};

/** What the matter is still owed, whatever the filter leaves below. */
type KnownOutstanding = Extract<
  ReturnType<typeof matterOutstanding>,
  { type: "known" }
>;

const OutstandingLead = ({
  amounts,
  overdueAmounts,
  overdueCount,
}: Omit<KnownOutstanding, "type">) => {
  const t = useTranslations("billing.invoices");
  const format = useFormatter();
  const formatAmounts = (entries: KnownOutstanding["amounts"]) =>
    format.list(
      entries.map(({ amountCents, currency }) =>
        formatCurrencyAmount(amountCents, currency),
      ),
    );
  return amounts.length === 0 ? (
    <BillingLead>{t("nothingOutstanding")}</BillingLead>
  ) : (
    <BillingLead
      detail={
        overdueCount > 0 ? (
          <>
            {t("overdueCount", { count: overdueCount })} ·{" "}
            {formatAmounts(overdueAmounts)}
          </>
        ) : undefined
      }
    >
      {t("payments.outstandingAmount", { amount: formatAmounts(amounts) })}
    </BillingLead>
  );
};

const InvoicesList = ({
  grant,
  onClearFilter,
  workspaceId,
  documentType,
  today,
}: Omit<InvoicesBodyProps, "createDisabledReason"> & { today: string }) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const format = useFormatter();
  const plainDate = (date: string) =>
    format.dateTime(plainDateEpoch(date), MEDIUM_DATE);
  const standingOf = (invoice: InvoiceListItem) => (
    <InvoiceStatusText
      overdue={isOverdue(invoice, today)}
      partiallyPaid={isPartiallyPaid(invoice)}
      settlement={invoice.settlement}
      status={invoice.status}
    />
  );
  const cells: Record<
    (typeof INVOICE_COLUMNS)[number]["id"],
    (invoice: InvoiceListItem) => ReactNode
  > = {
    invoiceNumber: (invoice) => {
      const quiet = [
        invoice.documentType === "invoice"
          ? null
          : t(INVOICE_DOCUMENT_TYPE_LABELS[invoice.documentType]),
        invoice.originalInvoiceNumber === null
          ? null
          : t("billing.invoices.creditFor", {
              invoiceNumber: invoice.originalInvoiceNumber,
            }),
        invoice.reference,
      ].filter((label) => label !== null && label !== "");
      return (
        <span className="flex flex-col gap-1">
          {invoice.invoiceNumber === null ? (
            <span className="text-muted-foreground">
              {t("billing.invoices.noNumberYet")}
            </span>
          ) : (
            <span className="font-medium">{invoice.invoiceNumber}</span>
          )}
          <span className="@xl/collection-toolbar:hidden">
            {standingOf(invoice)}
          </span>
          {quiet.length > 0 && (
            <span className="text-muted-foreground text-xs">
              {quiet.join(" · ")}
            </span>
          )}
          {invoice.dueDate !== null && (
            <span className="text-muted-foreground text-xs @xl/collection-toolbar:hidden">
              {t("billing.invoiceComposer.dueOn", {
                date: plainDate(invoice.dueDate),
              })}
            </span>
          )}
        </span>
      );
    },
    status: standingOf,
    invoiceDate: (invoice) => plainDate(invoice.invoiceDate),
    dueDate: (invoice) =>
      invoice.dueDate === null ? null : plainDate(invoice.dueDate),
    totalAmount: (invoice) =>
      formatCurrencyAmount(invoice.matterShare, invoice.currency),
  };
  const listed = useInfiniteQuery(
    invoicesInfiniteOptions(grant, {
      workspaceId,
      limit: INVOICES_PAGE_SIZE,
      documentType,
    }),
  );
  const view = queryView(listed);
  useQueryViewError(view, "InvoicesList:query");
  if (listed.data === undefined) {
    return view.type === "pending" ? (
      <ListSurface>
        <InvoicesTableSkeleton />
      </ListSurface>
    ) : (
      <QueryViewFeedback view={view} />
    );
  }
  const { data, fetchNextPage, hasNextPage, isFetchingNextPage } = listed;
  const invoices = data.pages.flatMap((page) => page.items);

  if (invoices.length === 0) {
    return (
      <ListSurface>
        <CollectionEmpty
          elsewhere={null}
          filters={{
            active: documentType !== null,
            onClear: onClearFilter,
            resultsAfterClear: "available",
          }}
          layout="page"
          noRecords={t("workspaces.views.noFilterResults")}
          search={null}
        />
      </ListSurface>
    );
  }

  return (
    <ListSurface>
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
        <BillingListFooter>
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
        </BillingListFooter>
      )}
    </ListSurface>
  );
};
