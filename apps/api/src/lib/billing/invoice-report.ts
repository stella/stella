import { panic, Result } from "better-result";

import type {
  InvoiceReport,
  InvoiceReportGroup,
  InvoiceReportQuery,
} from "@stll/api-contract/invoice-report";
import { signedInvoicePayment } from "@stll/invoicing/payment-amounts";
import { sha256Hex } from "@stll/sha256/bun";
import { stableStringify } from "@stll/stable-stringify";
import { Temporal } from "@stll/time";

import { INVOICE_PAYMENT_ORIGIN } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  loadInvoiceExport,
  MAX_EXPORT_INVOICES,
} from "@/api/lib/billing/invoice-export-records";
import { readInvoiceDocumentLines } from "@/api/lib/billing/invoice-lines";
import {
  invoicePaymentAmounts,
  paidAmountOf,
} from "@/api/lib/billing/invoice-payments";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type ReportScope = {
  query: InvoiceReportQuery;
  organizationId: SafeId<"organization">;
  workspaceIds: readonly SafeId<"workspace">[];
};

// Both the preview and archive consume this projection. Cash moves on its own
// date, including payments against documents outside the selected month.
export const loadInvoiceReport = async (
  tx: Transaction,
  { organizationId, workspaceIds, query: { month, basis } }: ReportScope,
) => {
  const start = Temporal.PlainDate.from(`${month}-01`);
  const first = start.toString();
  const last = start.with({ day: start.daysInMonth }).toString();
  const loaded = await loadInvoiceExport(tx, {
    organizationId,
    workspaceIds,
    period: { first, last, basis },
  });
  if (loaded.invoices.length > MAX_EXPORT_INVOICES) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_export_too_many",
        message: `More than ${MAX_EXPORT_INVOICES} invoices have documents or payments in this month.`,
        hint: "Use individual matter exports for this month.",
      }),
    );
  }
  const groups = new Map<string, InvoiceReportGroup>();
  const documents = new Map<string, (typeof loaded.invoices)[number]>();
  for (const invoice of loaded.invoices) {
    const {
      id,
      invoiceNumber: number,
      documentType,
      invoiceDate: issueDate,
      taxableSupplyDate,
      currency,
      sellerProfileId: sellerId,
    } = invoice;
    const seller = sellerId === null ? undefined : loaded.sellers.get(sellerId);
    if (seller === undefined || sellerId === null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_export_missing_seller",
          message: `Invoice ${number ?? id} has no seller profile.`,
          hint: "Restore the seller before exporting this period.",
        }),
      );
    }
    if (number === null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_export_not_issued",
          message: "An issued document has no invoice number.",
        }),
      );
    }
    const key = `${sellerId}/${currency}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        sellerId,
        sellerName: seller.legalName,
        currency,
        issued: 0,
        advances: 0,
        credits: 0,
        vat: 0,
        outstanding: 0,
        received: 0,
        refunded: 0,
        documents: [],
        legacySettlements: [],
        payments: [],
        vatBreakdown: [],
      };
      groups.set(key, group);
    }
    const { payments, creditedAmount } =
      loaded.ledger.get(id) ?? panic("Missing invoice ledger");
    for (const payment of payments) {
      const { paidOn, method, reference } = payment;
      if (payment.voidedAt !== null || paidOn < first || paidOn > last) {
        continue;
      }
      const amount = signedInvoicePayment(documentType, payment.amount);
      // A paid marker closes the balance. Its stored day and placeholder
      // method are not evidence of when or how money changed hands.
      if (payment.origin === INVOICE_PAYMENT_ORIGIN.LEGACY) {
        group.legacySettlements.push({
          id: payment.id,
          invoiceId: id,
          number,
          recordDate: paidOn,
          amount,
        });
        continue;
      }
      group.payments.push({
        id: payment.id,
        invoiceId: id,
        number,
        paidOn,
        method,
        reference,
        amount,
      });
      if (amount < 0) {
        group.refunded -= amount;
      } else {
        group.received += amount;
      }
    }
    const date =
      basis === "supply" ? (taxableSupplyDate ?? issueDate) : issueDate;
    if (date < first || date > last) {
      continue;
    }
    documents.set(id, invoice);
    const { totals } = readInvoiceDocumentLines(invoice);
    const { grossAmountMinor: gross, vatAmountMinor: vat } = totals;
    const balance = invoicePaymentAmounts({
      status: invoice.status,
      totalAmount: gross,
      paidAmount: paidAmountOf(payments),
      creditedAmount,
    });
    const outstanding =
      documentType === "credit_note" || balance.settlement.kind !== "open"
        ? 0
        : balance.outstandingAmount;
    group.documents.push({
      id,
      number,
      documentType,
      issueDate,
      taxableSupplyDate,
      gross,
      vat,
      outstanding,
    });
    group.outstanding += outstanding;
    switch (documentType) {
      case "invoice":
        group.issued += gross;
        break;
      case "advance":
        group.advances += gross;
        break;
      case "credit_note":
        group.credits += gross;
        break;
      default:
        documentType satisfies never;
        return panic("Unknown invoice type");
    }
    group.vat += vat;
    for (const line of totals.vatBreakdown) {
      const { vatRateBps: rateBps, vatTreatment: treatment } = line;
      let bucket = group.vatBreakdown.find(
        (row) => row.rateBps === rateBps && row.treatment === treatment,
      );
      if (!bucket) {
        bucket = { rateBps, treatment, net: 0, vat: 0 };
        group.vatBreakdown.push(bucket);
      }
      bucket.net += line.netAmountMinor;
      bucket.vat += line.vatAmountMinor;
    }
  }
  const summary = { month, basis, groups: [...groups.values()] };
  // Only document sellers supply profile details to the archive. Key them by
  // ID so the order of the profile query cannot invalidate a preview.
  const documentSellerIds = new Set(
    summary.groups
      .filter((group) => group.documents.length > 0)
      .map((group) => group.sellerId),
  );
  const sellers = Object.fromEntries(
    [...loaded.sellers].filter(([id]) => documentSellerIds.has(id)),
  );
  const report = {
    ...summary,
    revision: sha256Hex(stableStringify({ summary, sellers })),
  } satisfies InvoiceReport;
  return Result.ok({ report, loaded, documents });
};
