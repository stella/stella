import { Result } from "better-result";

import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { billCreatedDraft } from "@/api/lib/billing/invoice-create-operation";
import { invoiceLineVat } from "@/api/lib/billing/invoice-line-vat";
import { resolveInvoicePrefill } from "@/api/lib/billing/invoice-prefill";

type AppendClientMatterOptions = Omit<
  Parameters<typeof billCreatedDraft>[1],
  "auditAction" | "billing" | "documentType" | "originalInvoiceId"
> & { supplyDate: string };

/** All matters use the same invoice supply date, seller and client VAT decision. */
export const appendClientInvoiceMatter = async (
  tx: Transaction,
  { supplyDate, ...options }: AppendClientMatterOptions,
) => {
  const prefill = await resolveInvoicePrefill(tx, {
    organizationId: options.organizationId,
    workspaceId: options.workspaceId,
    sellerProfileId: options.body.sellerProfileId,
    supplyDate,
  });
  const vat = invoiceLineVat(prefill.vat, options.body.exemptionReason ?? null);
  if (vat.isErr()) {
    return Result.err(vat.error);
  }
  return await billCreatedDraft(tx, {
    ...options,
    auditAction: AUDIT_ACTION.UPDATE,
    billing: { type: "work", vat: vat.value, flatFee: null },
    documentType: "invoice",
    originalInvoiceId: null,
  });
};
