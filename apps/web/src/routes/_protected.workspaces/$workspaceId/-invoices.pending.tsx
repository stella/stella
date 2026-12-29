import type { ComponentProps, ReactNode } from "react";

import { ButtonFace, SelectTriggerFace } from "@stll/ui/control-face";
import { DownloadIcon } from "@stll/ui/icons";
import { ListSurface } from "@stll/ui/list-shell";
import {
  Table,
  TableBody,
  TableCellFace,
  TableHead,
  TableHeader,
  TableRow,
  TableSkeletonRows,
} from "@stll/ui/table-shell";
import { cn } from "@stll/ui/utils";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

import {
  BillingCreateFace,
  BillingLeadPending,
  BillingPageShell,
} from "./-components/billing/billing-page.pending";

export const InvoicesShell = (
  props: Pick<
    ComponentProps<typeof BillingPageShell>,
    "actions" | "children" | "create" | "viewSwitch"
  >,
) => <BillingPageShell {...props} title="common.invoices" />;

type InvoiceColumn = {
  id: string;
  header: Parameters<typeof PendingText>[0]["id"];
  bar: string;
  align?: "start" | "end";
  className?: string;
  numeric?: boolean;
  tone?: "muted";
};

/** The columns, each leaving where the page has no room for it, so the table
 *  never scrolls sideways. */
export const INVOICE_COLUMNS = [
  {
    id: "invoiceNumber",
    header: "billing.invoices.invoiceNumber",
    bar: "w-24",
    className: "whitespace-normal",
  },
  {
    id: "status",
    header: "common.status",
    bar: "w-16",
    className: "@max-xl/collection-toolbar:hidden",
  },
  {
    id: "invoiceDate",
    header: "billing.invoices.invoiceDate",
    align: "start",
    numeric: true,
    tone: "muted",
    bar: "w-20",
    className: "@max-2xl/collection-toolbar:hidden",
  },
  {
    id: "dueDate",
    header: "billing.invoices.dueDate",
    align: "start",
    numeric: true,
    tone: "muted",
    bar: "w-20",
    className: "@max-xl/collection-toolbar:hidden",
  },
  {
    id: "totalAmount",
    header: "billing.invoices.totalAmount",
    align: "end",
    numeric: true,
    bar: "ms-auto w-20",
  },
] as const satisfies readonly InvoiceColumn[];

export const InvoicesTableShell = ({ children }: { children: ReactNode }) => (
  <Table inset="card" scroll="parent">
    <TableHeader>
      <TableRow>
        {INVOICE_COLUMNS.map((column: InvoiceColumn) => (
          <TableHead
            align={column.align}
            className={column.className}
            key={column.id}
          >
            <PendingText id={column.header} />
          </TableHead>
        ))}
      </TableRow>
    </TableHeader>
    <TableBody>{children}</TableBody>
  </Table>
);

export const InvoiceCell = ({
  column,
  children,
}: {
  column: InvoiceColumn;
  children: ReactNode;
}) => (
  <TableCellFace
    align={column.align}
    className={cn("h-14", column.className)}
    numeric={column.numeric}
    tone={column.tone}
  >
    {children}
  </TableCellFace>
);

export const InvoicesTableSkeleton = () => (
  <InvoicesTableShell>
    <TableSkeletonRows
      columns={INVOICE_COLUMNS}
      count={3}
      rowClassName="h-14"
    />
  </InvoicesTableShell>
);

export const InvoicesBodySkeleton = () => (
  <>
    <BillingLeadPending detail={false} />
    <ListSurface>
      <InvoicesTableSkeleton />
    </ListSurface>
  </>
);

export const InvoicesPending = framePendingView(() => {
  const queryClient = usePendingCache();
  const canCreate =
    queryClient !== null &&
    cachedRoleGrants(queryClient, { invoice: ["create"] });
  return (
    <InvoicesShell
      actions={
        <ButtonFace size="sm" variant="ghost">
          <DownloadIcon className="size-3.5" />
          <span className="@max-4xl/collection-toolbar:hidden">
            <PendingText id="clauses.export" />
          </span>
        </ButtonFace>
      }
      create={
        canCreate && (
          <BillingCreateFace label="billing.invoices.createInvoice" />
        )
      }
      viewSwitch={
        <SelectTriggerFace className="w-auto max-w-full min-w-0" size="sm">
          <PendingText id="billing.invoices.allDocuments" />
        </SelectTriggerFace>
      }
    >
      <InvoicesBodySkeleton />
    </InvoicesShell>
  );
});
