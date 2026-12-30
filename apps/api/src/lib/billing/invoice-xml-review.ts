import {
  type InvoiceExportRecord,
  invoiceXmlPaymentConflicts,
} from "@stll/invoicing";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import type { Transaction } from "@/api/db/types";
import type { INVOICE_EXPORT_FORMATS } from "@/api/lib/billing/invoice-export-file";
import type { SafeId } from "@/api/lib/branded-types";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type Format = (typeof INVOICE_EXPORT_FORMATS)[number] | "none";

const XML_FORMAT = {
  none: false,
  xlsx: false,
  xlsx_lines: false,
  xlsx_payments: false,
  eso9: false,
  ledes_1998b: false,
  pohoda: true,
  money_s3: true,
  flexibee: true,
  isdoc: true,
  ubl: true,
  peppol_sk: true,
  ksef_fa3: true,
} as const satisfies Record<Format, boolean>;

type Selection = Pick<InvoiceExportRecord, "paymentInstruction"> & {
  invoiceNumber: string | null;
};

/** Check every selected document before splitting by seller or rendering individual files. */
export const invoiceXmlConflicts = (
  format: Format,
  selection: readonly Selection[],
) => (XML_FORMAT[format] ? invoiceXmlPaymentConflicts(selection) : []);

type RefusalOptions = {
  conflicts: readonly Selection[];
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceIds: readonly SafeId<"workspace">[];
  memberRole: AuthorizedMemberRole;
};

/** A refusal that names documents is itself a billing read. */
export const invoiceXmlRefusal = async (
  tx: Transaction,
  {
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
  const blockedInvoiceNumbers = conflicts
    .map(({ invoiceNumber }) => invoiceNumber)
    .filter((number) => number !== null)
    .filter((number) => number.length > 0);
  if (
    !workspaceIds.length ||
    access.type !== "held" ||
    access.workspaceIds.length !== workspaceIds.length ||
    !blockedInvoiceNumbers.length ||
    blockedInvoiceNumbers.length !== conflicts.length
  ) {
    return new HandlerError({
      status: 404,
      code: "not_found",
      message: "Invoice not found",
    });
  }
  return new HandlerError({
    status: 409,
    code: "invoice_report_import_unsupported",
    message: "XML cannot preserve cash or card payment instructions.",
    hint: "Export without XML, or exclude the listed invoices.",
    blockedInvoiceNumbers,
  });
};
