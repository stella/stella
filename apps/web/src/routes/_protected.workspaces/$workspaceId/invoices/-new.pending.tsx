import type { ReactNode } from "react";

import { ScrollArea } from "@stll/ui/scroll-area";

import { InvoiceComposerSkeleton } from "@/components/billing/invoice-composer.pending";
import { PageBackBarFace } from "@/components/page-back.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

/**
 * The invoice composer's frame: the bar that leads back to the matter's
 * invoices, over the composer.
 */
export const NewInvoiceShell = ({
  bar,
  children,
}: {
  bar: ReactNode;
  children: ReactNode;
}) => (
  <div className="flex h-full flex-col">
    {bar}
    {children}
  </div>
);

export const NewInvoicePending = framePendingView(() => (
  <NewInvoiceShell
    bar={
      <PageBackBarFace
        title={<PendingText id="billing.invoiceComposer.title" />}
      />
    }
  >
    <ScrollArea className="flex-1">
      <InvoiceComposerSkeleton />
    </ScrollArea>
  </NewInvoiceShell>
));
