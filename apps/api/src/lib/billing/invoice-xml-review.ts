import {
  type BlockedInvoiceDocument,
  type INVOICE_XML_FORMAT,
  INVOICE_XML_REVIEW_ACCEPT,
  isInvoiceXmlFormat,
} from "@stll/api-contract/invoice-report";
import { invoiceXmlExportConflicts } from "@stll/invoicing";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import type { Transaction } from "@/api/db/types";
import {
  exportOriginalOf,
  invoiceExportWorkspaceId,
  type LoadedExport,
} from "@/api/lib/billing/invoice-export-records";
import { readInvoiceSourceLines } from "@/api/lib/billing/invoice-lines";
import type { SafeId } from "@/api/lib/branded-types";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type Selection = LoadedExport["invoices"][number];

/** Check every selected document before splitting by seller or rendering individual files. */
export const invoiceXmlConflicts = (
  format: keyof typeof INVOICE_XML_FORMAT,
  selection: readonly Selection[],
  loaded: Pick<LoadedExport, "sellers" | "originals">,
) => {
  if (!isInvoiceXmlFormat(format)) {
    return [];
  }
  return invoiceXmlExportConflicts(
    format,
    selection.map((invoice) => ({
      invoice,
      lines: format === "ubl" ? readInvoiceSourceLines(invoice) : invoice.lines,
      seller: {
        registrationNumber: invoice.sellerProfileId
          ? (loaded.sellers.get(invoice.sellerProfileId)?.registrationId ??
            null)
          : null,
      },
      number: invoice.invoiceNumber ?? "",
      originalNumber: exportOriginalOf(loaded, invoice)?.number ?? null,
      reference: invoice.reference,
      paymentInstruction: invoice.paymentInstruction,
    })),
  );
};

type RefusalOptions = {
  conflicts: ReturnType<typeof invoiceXmlConflicts>;
  sellers: LoadedExport["sellers"];
  request: Request;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceIds: readonly SafeId<"workspace">[];
  memberRole: AuthorizedMemberRole;
};

const unavailable = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Invoice not found",
  });

/** A refusal that names documents is itself a billing read. */
export const invoiceXmlRefusal = async (
  tx: Transaction,
  {
    sellers,
    request,
    conflicts,
    organizationId,
    userId,
    workspaceIds,
    memberRole,
  }: RefusalOptions,
) => {
  const access = await holdMemberAccessOnTx(tx, {
    organizationId,
    userId,
    workspaceIds,
    permission: {
      authority: memberRole,
      required: BILLING_MATTER_READ_PERMISSION,
    },
  });
  if (
    !conflicts.length ||
    !workspaceIds.length ||
    access.type !== "held" ||
    access.workspaceIds.length !== workspaceIds.length
  ) {
    return unavailable();
  }
  const blockedInvoiceDocuments: BlockedInvoiceDocument[] = [];
  for (const {
    document: { invoice },
    reason,
  } of conflicts) {
    const workspaceId = invoiceExportWorkspaceId(invoice);
    if (
      !invoice.invoiceNumber ||
      !workspaceId ||
      !access.workspaceIds.includes(workspaceId)
    ) {
      return unavailable();
    }
    const seller =
      invoice.sellerProfileId === null
        ? undefined
        : sellers.get(invoice.sellerProfileId);
    blockedInvoiceDocuments.push({
      reason,
      documentType: invoice.documentType,
      invoiceId: invoice.id,
      number: invoice.invoiceNumber,
      sellerName: seller?.legalName.trim() || null,
      workspaceId,
    });
  }
  return new HandlerError({
    status: 409,
    code: "invoice_report_import_unsupported",
    message: "This format cannot represent every selected invoice.",
    hint: "Export without XML, or exclude the listed invoices.",
    ...(request.headers.get("Accept") === INVOICE_XML_REVIEW_ACCEPT
      ? { blockedInvoiceDocuments }
      : {}),
    blockedInvoiceNumbers: blockedInvoiceDocuments.map(
      (document) => document.number,
    ),
  });
};
