import { useState } from "react";

import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Heading } from "@stll/ui/heading";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { InvoiceActionButton } from "@/features/billing/invoice-transition";
import { usePermissions } from "@/hooks/use-permissions";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import type { InvoiceStatus } from "@/lib/workspaces/queries/invoices";

import {
  AdvanceDeductionDialog,
  type DeductionDetail,
} from "./advance-deduction-dialog";
import { InvoiceStatusBadge } from "./invoice-status-badge";

type BoundedRows<Row> =
  | { type: "complete"; rows: readonly Row[] }
  | { type: "overflow"; cap: number };

type DeductedAdvance = {
  advanceInvoiceId: string;
  advanceNumber: string;
  amount: number;
};

type DeductibleAdvance = {
  id: string;
  invoiceNumber: string | null;
  invoiceDate: string;
  paidAmount: number;
  deductedAmount: number;
  deductibleAmount: number;
};

type DeductingInvoice = {
  id: string;
  status: InvoiceStatus;
  documentType: "invoice" | "advance" | "credit_note";
  /** Set once issued; a reverted draft keeps it and its deductions. */
  finalizedAt: string | null;
  currency: string;
  totalAmount: number;
  advanceDeductions: readonly DeductedAdvance[];
  deductibleAdvances: BoundedRows<DeductibleAdvance>;
};

/** The paid advances a draft final invoice can deduct, or none past the listing cap. */
const listedAdvances = (listing: BoundedRows<DeductibleAdvance>) => {
  switch (listing.type) {
    case "complete":
      return listing.rows;
    case "overflow":
      return [];
    default:
      listing satisfies never;
      return panic("Unknown deductible advance listing");
  }
};

/** Opens the advance deductions of a draft final invoice that was never issued. */
export const DeductAdvanceAction = ({
  detail,
  grant,
  workspaceId,
}: {
  grant: BillingReadGrant;
  detail: DeductionDetail<DeductingInvoice>;
  workspaceId: string;
}) => {
  const { data: invoice } = detail;
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const canUpdateInvoice = usePermissions({ invoice: ["update"] });
  const advances = listedAdvances(invoice.deductibleAdvances);
  if (
    !canUpdateInvoice ||
    invoice.status !== "draft" ||
    invoice.finalizedAt !== null ||
    invoice.documentType !== "invoice" ||
    (advances.length === 0 && invoice.advanceDeductions.length === 0)
  ) {
    return null;
  }
  return (
    <>
      <InvoiceActionButton
        onClick={() => setOpen(true)}
        size="sm"
        variant="outline"
      >
        {t("billing.invoices.deduction.deductAdvance")}
      </InvoiceActionButton>
      <AdvanceDeductionDialog
        advances={advances}
        detail={detail}
        grant={grant}
        onOpenChange={setOpen}
        open={open}
        workspaceId={workspaceId}
      />
    </>
  );
};

/** The advances a final invoice deducts, each linked, and what is still due. */
export const InvoiceAdvanceDeductionsSection = ({
  invoice,
  workspaceId,
}: {
  invoice: DeductingInvoice;
  workspaceId: string;
}) => {
  const t = useTranslations();
  if (invoice.advanceDeductions.length === 0) {
    return invoice.deductibleAdvances.type === "overflow" &&
      invoice.status === "draft" ? (
      <p className="text-muted-foreground text-sm">
        {t("billing.invoices.deduction.tooMany")}
      </p>
    ) : null;
  }
  return (
    <section className="flex flex-col gap-2 rounded-lg border p-4">
      <Heading level={3} variant="label">
        {t("billing.invoices.deduction.deductedAdvances")}
      </Heading>
      <ul className="flex flex-col divide-y">
        {invoice.advanceDeductions.map((deduction) => (
          <li
            className="flex items-center justify-between gap-3 py-1.5 text-sm"
            key={deduction.advanceInvoiceId}
          >
            <Link
              className="underline-offset-4 hover:underline"
              params={{ workspaceId, invoiceId: deduction.advanceInvoiceId }}
              to="/workspaces/$workspaceId/invoices/$invoiceId"
            >
              {deduction.advanceNumber}
            </Link>
            <span className="tabular-nums">
              {formatCurrencyAmount(-deduction.amount, invoice.currency)}
            </span>
          </li>
        ))}
      </ul>
      <p className="text-sm font-medium tabular-nums">
        {t("billing.invoices.deduction.amountDue", {
          amount: formatCurrencyAmount(invoice.totalAmount, invoice.currency),
        })}
      </p>
    </section>
  );
};

type DeductingUse = {
  invoiceId: string;
  invoiceNumber: string | null;
  status: InvoiceStatus;
  amount: number;
};

/** The invoices that deduct an advance, with their status and the gross each takes. */
export const AdvanceDeductedBySection = ({
  advance,
  workspaceId,
}: {
  advance: {
    documentType: DeductingInvoice["documentType"];
    currency: string;
    deductedBy: BoundedRows<DeductingUse>;
  };
  workspaceId: string;
}) => {
  const t = useTranslations();
  if (advance.documentType !== "advance") {
    return null;
  }
  const listing = advance.deductedBy;
  switch (listing.type) {
    case "complete":
      break;
    case "overflow":
      return (
        <p className="text-muted-foreground text-sm">
          {t("billing.invoices.deduction.deductedBy")}
        </p>
      );
    default:
      listing satisfies never;
      return panic("Unknown advance deduction listing");
  }
  if (listing.rows.length === 0) {
    return null;
  }
  return (
    <section className="flex flex-col gap-2 rounded-lg border p-4">
      <Heading level={3} variant="label">
        {t("billing.invoices.deduction.deductedBy")}
      </Heading>
      <ul className="flex flex-col divide-y">
        {listing.rows.map((use) => (
          <li
            className="flex items-center justify-between gap-3 py-1.5 text-sm"
            key={use.invoiceId}
          >
            <span className="flex items-center gap-2">
              <Link
                className="underline-offset-4 hover:underline"
                params={{ workspaceId, invoiceId: use.invoiceId }}
                to="/workspaces/$workspaceId/invoices/$invoiceId"
              >
                {use.invoiceNumber ?? t("billing.invoices.statuses.draft")}
              </Link>
              <InvoiceStatusBadge status={use.status} />
            </span>
            <span className="tabular-nums">
              {formatCurrencyAmount(use.amount, advance.currency)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
};
