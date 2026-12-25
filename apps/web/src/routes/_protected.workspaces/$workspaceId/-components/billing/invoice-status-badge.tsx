import { useTranslations } from "use-intl";

import { cn } from "@stll/ui/utils";

import {
  INVOICE_DOCUMENT_TYPE_LABELS,
  type InvoiceDocumentType,
} from "@/components/billing/invoice-document-type";
import type { InvoiceStatus } from "@/lib/workspaces/queries/invoices";

const INVOICE_STATUS_STYLES = {
  draft: "bg-muted text-muted-foreground",
  finalized: "bg-info/12 text-info-foreground",
  sent: "bg-warning/12 text-warning-foreground",
  paid: "bg-success/12 text-success-foreground",
  void: "bg-destructive/12 text-destructive-foreground",
} as const satisfies Record<InvoiceStatus, string>;

type InvoiceStatusBadgeProps = {
  status: InvoiceStatus;
  /** A sent invoice with some payments recorded but not yet settled. */
  partiallyPaid?: boolean;
  /**
   * How the invoice stands: credit notes covering it alone (credited) or
   * payments beyond what they leave (a refund due) are not money received.
   */
  settlement?: { kind: "open" | "paid" | "credited" | "overpaid" };
  className?: string;
};

export const InvoiceStatusBadge = ({
  status,
  partiallyPaid = false,
  settlement,
  className,
}: InvoiceStatusBadgeProps) => {
  const t = useTranslations("billing.invoices");
  const label = (() => {
    if (settlement?.kind === "credited") {
      return t("payments.credited");
    }
    if (settlement?.kind === "overpaid") {
      return t("payments.refundDue");
    }
    return partiallyPaid
      ? t("payments.partiallyPaid")
      : t(`statuses.${status}`);
  })();

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium",
        INVOICE_STATUS_STYLES[status],
        className,
      )}
    >
      {label}
    </span>
  );
};

/** Names an advance or a credit note; an ordinary invoice needs no label. */
export const InvoiceDocumentTypeBadge = ({
  documentType,
}: {
  documentType: InvoiceDocumentType;
}) => {
  const t = useTranslations();
  return documentType === "invoice" ? null : (
    <span className="text-muted-foreground inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium">
      {t(INVOICE_DOCUMENT_TYPE_LABELS[documentType])}
    </span>
  );
};
