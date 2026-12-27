import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table-shell";
import { cn } from "@stll/ui/utils";

import { BillingCard } from "@/components/billing/billing-card.pending";
import { PageBackBarFace } from "@/components/page-back.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { BillingLeadPending } from "@/routes/_protected.workspaces/$workspaceId/-components/billing/billing-page.pending";

export const InvoiceDetailShell = ({
  bar,
  children,
}: {
  bar: ReactNode;
  children: ReactNode;
}) => (
  <div className="flex h-full flex-col">
    {bar}
    <ScrollArea className="flex-1">
      <div className="p-4 tabular-nums sm:p-6">{children}</div>
    </ScrollArea>
  </div>
);

export const InvoiceDetailBody = ({ children }: { children: ReactNode }) => (
  <div className="mx-auto flex max-w-4xl flex-col gap-6">{children}</div>
);

export const InvoiceDetailInfo = ({ children }: { children: ReactNode }) => (
  <div className="grid grid-cols-2 gap-4 rounded-lg border p-4 sm:grid-cols-4">
    {children}
  </div>
);

export const InfoCell = ({
  label,
  value,
}: {
  label: ReactNode;
  value: ReactNode;
}) => (
  <div>
    <div className="text-muted-foreground text-xs">{label}</div>
    <div className="mt-0.5 text-sm font-medium tabular-nums">{value}</div>
  </div>
);

export const InvoiceEntrySection = ({
  summary,
  children,
}: {
  summary: ReactNode;
  children: ReactNode;
}) => (
  <BillingCard
    aside={summary}
    title={<PendingText id="billing.invoices.linkedTimeEntries" />}
  >
    {children}
  </BillingCard>
);

const ENTRY_COLUMNS = [
  {
    id: "context",
    header: "chat.composerMenu.context",
    align: "start",
  },
  { id: "date", header: "common.date", align: "start" },
  {
    id: "narrative",
    header: "billing.narrative",
    align: "start",
  },
  { id: "hours", header: "billing.hours", align: "end" },
  { id: "amount", header: "billing.amount", align: "end" },
] as const;

export const InvoiceEntryTable = ({
  children,
  editable = false,
}: {
  children: ReactNode;
  editable?: boolean;
}) => (
  <ScrollArea className="h-auto">
    <Table inset="card" scroll="parent">
      <TableHeader>
        <TableRow>
          {ENTRY_COLUMNS.map((column) => (
            <TableHead align={column.align} key={column.id}>
              <PendingText id={column.header} />
            </TableHead>
          ))}
          {editable && <TableHead className="w-10" />}
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  </ScrollArea>
);

type InvoiceLineHeadProps = {
  /** The name of the last column, which says what its amounts include. */
  children: ReactNode;
  editable?: boolean;
};

/** The names over an invoice's lines; a phone keeps the first and the last. */
export const InvoiceLineHead = ({
  children,
  editable = false,
}: InvoiceLineHeadProps) => (
  <div
    className={cn(
      "text-muted-foreground grid grid-cols-[1fr_auto] px-4 pt-3 text-xs sm:grid-cols-[1fr_7rem_9rem_9rem]",
      editable ? "gap-2" : "gap-4",
    )}
  >
    <span>
      <PendingText id="common.description" />
    </span>
    <span className={cn("max-sm:hidden", !editable && "text-end")}>
      <PendingText id="billing.invoices.lineOverrides.quantity" />
    </span>
    <span className={cn("max-sm:hidden", !editable && "text-end")}>
      <PendingText id="billing.invoiceComposer.rate" />
    </span>
    <span className="text-end">{children}</span>
  </div>
);

const LINE_BARS = [
  { bar: "max-w-64" },
  { bar: "max-w-52" },
  { bar: "max-w-72" },
];

const InvoiceLinesSkeleton = () => (
  <BillingCard title={<FaceLabelPending className="w-40" />}>
    <InvoiceLineHead>
      <PendingText id="billing.amount" />
    </InvoiceLineHead>
    {LINE_BARS.map(({ bar }) => (
      <div
        className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 px-4 py-3 sm:grid-cols-[1fr_7rem_9rem_9rem]"
        key={bar}
      >
        <Skeleton className={cn("h-5 w-full max-sm:col-span-2", bar)} />
        <Skeleton className="h-5 w-14 sm:justify-self-end" />
        <Skeleton className="h-5 w-20 justify-self-end max-sm:hidden" />
        <Skeleton className="h-5 w-24 justify-self-end" />
      </div>
    ))}
  </BillingCard>
);

const INFO_LABELS = [
  { id: "billing.invoices.invoiceDate" },
  { id: "billing.invoices.dueDate" },
] as const;

export const InvoiceDetailSkeleton = () => (
  <InvoiceDetailBody>
    <div className="flex flex-wrap items-start justify-between gap-4">
      <BillingLeadPending detail />
      <div className="ms-auto flex items-center gap-2">
        <Skeleton className="h-8 w-24 rounded-md" />
        <Skeleton className="h-8 w-24 rounded-md" />
      </div>
    </div>
    <InvoiceDetailInfo>
      {INFO_LABELS.map(({ id }) => (
        <InfoCell
          key={id}
          label={<PendingText barClassName="w-16" id={id} />}
          value={<Skeleton className="h-5 w-24" />}
        />
      ))}
    </InvoiceDetailInfo>
    <InvoiceLinesSkeleton />
  </InvoiceDetailBody>
);

export const InvoiceDetailPending = framePendingView(() => (
  <InvoiceDetailShell
    bar={<PageBackBarFace title={<FaceLabelPending className="w-24" />} />}
  >
    <InvoiceDetailSkeleton />
  </InvoiceDetailShell>
));
