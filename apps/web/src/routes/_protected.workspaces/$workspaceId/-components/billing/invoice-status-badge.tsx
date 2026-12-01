import { useTranslations } from "use-intl";

import { cn } from "@stll/ui/utils";

import {
  INVOICE_DOCUMENT_TYPE_LABELS,
  type InvoiceDocumentType,
} from "@/components/billing/invoice-document-type";
import type { InvoiceStatus } from "@/lib/workspaces/queries/invoices";

const INVOICE_STATUS_STYLES = {
  draft: "bg-muted text-muted-foreground",
  finalized: "bg-[var(--option-blue-bg)] text-[var(--option-blue-fg)]",
  sent: "bg-[var(--option-amber-bg)] text-[var(--option-amber-fg)]",
  paid: "bg-[var(--option-emerald-bg)] text-[var(--option-emerald-fg)]",
  void: "bg-[var(--option-red-bg)] text-[var(--option-red-fg)]",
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
