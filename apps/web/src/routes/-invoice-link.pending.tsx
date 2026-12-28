import type { PropsWithChildren, ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { DownloadIcon } from "@stll/ui/icons";
import {
  List,
  LIST_ITEM_ROW_CLASS,
  ListGroup,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListGroupTitlePending,
} from "@stll/ui/list-shell";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The page's column, around the invoice or the reason it did not open. */
export const InvoiceLinkShell = ({ children }: PropsWithChildren) => (
  <main className="flex min-h-full flex-1 justify-center px-6 py-10 sm:py-16">
    <div className="w-full max-w-xl">{children}</div>
  </main>
);

type InvoiceSummaryShapeProps = {
  /** Who issued the invoice. */
  seller: ReactNode;
  /** What is due, or that nothing is. */
  title: ReactNode;
  /** By when, or what follows from it. */
  line: ReactNode;
  /** How to pay; an invoice with nothing due has none. */
  payment: ReactNode;
  facts: ReactNode;
  expiry: ReactNode;
  files: ReactNode;
};

/**
 * The invoice a client opens: what to pay and by when first, how to pay it
 * next, then the invoice's facts, each stated once, and its files.
 */
export const InvoiceSummaryShape = ({
  expiry,
  facts,
  files,
  line,
  payment,
  seller,
  title,
}: InvoiceSummaryShapeProps) => (
  <div className="flex flex-col gap-8">
    <header className="flex flex-col gap-1">
      <p className="mb-5 min-h-5 text-sm font-medium">{seller}</p>
      <Heading level={1} variant="display">
        {title}
      </Heading>
      <p className="text-muted-foreground text-sm empty:hidden">{line}</p>
    </header>
    {payment}
    {facts}
    <footer className="flex flex-wrap items-center justify-end gap-2">
      <p className="text-muted-foreground me-auto text-xs max-sm:w-full max-sm:pb-2">
        {expiry}
      </p>
      {files}
    </footer>
  </div>
);

type InvoiceFactGroupProps = PropsWithChildren<{
  /** Left out where the page's own title already says it. */
  title?: ReactNode;
}>;

export const InvoiceFactGroup = ({
  children,
  title,
}: InvoiceFactGroupProps) => (
  <ListGroup>
    {title !== undefined && (
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle>{title}</ListGroupTitle>
        </ListGroupHeading>
      </ListGroupHeader>
    )}
    {children}
  </ListGroup>
);

type InvoiceFactProps = {
  label: ReactNode;
  value: ReactNode;
  copy?: ReactNode;
};

/** One fact of the invoice (its customer, a date, a total, an account). */
export const InvoiceFact = ({ copy, label, value }: InvoiceFactProps) => (
  <li className="flex">
    <div className={LIST_ITEM_ROW_CLASS}>
      <span
        className="text-muted-foreground w-28 shrink-0 text-sm sm:w-36"
        role="term"
      >
        {label}
      </span>
      <span
        className="min-w-0 flex-1 text-sm wrap-anywhere tabular-nums"
        role="definition"
      >
        {value}
      </span>
      {copy}
    </div>
  </li>
);

// The customer, issue and supply dates, then net, VAT and the total: the
// facts an issued invoice states.
const PENDING_FACT_KEYS = ["buyer", "issue", "supply", "net", "vat", "total"];

/** The invoice before the link's read has answered. */
export const InvoiceSummaryPending = () => (
  <InvoiceSummaryShape
    expiry={<FaceLabelPending className="w-48" />}
    facts={
      <InvoiceFactGroup title={<ListGroupTitlePending />}>
        <List>
          {PENDING_FACT_KEYS.map((key) => (
            <InvoiceFact
              key={key}
              label={<FaceLabelPending className="w-16" />}
              value={<FaceLabelPending className="w-24" />}
            />
          ))}
        </List>
      </InvoiceFactGroup>
    }
    files={
      // The PDF is always there; an e-invoice joins it only when one exists.
      <ButtonFace size="default" variant="default">
        <DownloadIcon className="size-4" />
        <PendingText barClassName="w-24" id="templates.downloadPdf" />
      </ButtonFace>
    }
    line={<FaceLabelPending className="w-32" />}
    payment={null}
    seller={<FaceLabelPending className="w-32" />}
    title={<FaceLabelPending className="w-48" />}
  />
);

export const InvoiceLinkPending = framePendingView(() => (
  <InvoiceLinkShell>
    <InvoiceSummaryPending />
  </InvoiceLinkShell>
));
