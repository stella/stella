import { useTranslations } from "use-intl";

import { ListItemStatus } from "@stll/ui/list";
import type { StatusTone } from "@stll/ui/list";
import { cn } from "@stll/ui/utils";

import {
  INVOICE_DOCUMENT_TYPE_LABELS,
  type InvoiceDocumentType,
} from "@/components/billing/invoice-document-type";
import type { InvoiceStatus } from "@/lib/workspaces/queries/invoices";

/** Amber and red are kept for what needs someone: an invoice that is sent and
 *  not yet due stands as it should. */
const INVOICE_STATUS_TONE = {
  draft: "neutral",
  finalized: "neutral",
  sent: "neutral",
  paid: "success",
  void: "neutral",
} as const satisfies Record<InvoiceStatus, StatusTone>;

const INVOICE_BADGE_CLASS = {
  neutral: "bg-muted text-muted-foreground",
  success: "bg-success/12 text-success-foreground",
  warning: "bg-warning/12 text-warning-foreground",
  destructive: "bg-destructive/12 text-destructive-foreground",
} as const satisfies Record<StatusTone, string>;

type InvoiceStanding = {
  status: InvoiceStatus;
  /** A sent invoice with some payments recorded but not yet settled. */
  partiallyPaid?: boolean;
  /**
   * How the invoice stands: credit notes covering it alone (credited) or
   * payments beyond what they leave (a refund due) are not money received.
   */
  settlement?: { kind: "open" | "paid" | "credited" | "overpaid" };
};

const invoiceTone = ({ settlement, status }: InvoiceStanding): StatusTone =>
  settlement?.kind === "overpaid" ? "warning" : INVOICE_STATUS_TONE[status];

const useInvoiceStatusLabel = ({
  status,
  partiallyPaid = false,
  settlement,
}: InvoiceStanding): string => {
  const t = useTranslations("billing.invoices");
  if (settlement?.kind === "credited") {
    return t("payments.credited");
  }
  if (settlement?.kind === "overpaid") {
    return t("payments.refundDue");
  }
  return partiallyPaid ? t("payments.partiallyPaid") : t(`statuses.${status}`);
};

export const InvoiceStatusBadge = ({
  className,
  ...standing
}: InvoiceStanding & { className?: string }) => {
  const label = useInvoiceStatusLabel(standing);

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium",
        INVOICE_BADGE_CLASS[invoiceTone(standing)],
        className,
      )}
    >
      {label}
    </span>
  );
};

/** The same status in a list's row: a dot and its label. A payment that is
 *  late is said before how far the invoice got. */
export const InvoiceStatusText = ({
  overdue,
  ...standing
}: InvoiceStanding & { overdue: boolean }) => {
  const t = useTranslations("billing.invoices");
  const label = useInvoiceStatusLabel(standing);
  if (overdue) {
    return <ListItemStatus tone="destructive">{t("overdue")}</ListItemStatus>;
  }
  return <ListItemStatus tone={invoiceTone(standing)}>{label}</ListItemStatus>;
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
