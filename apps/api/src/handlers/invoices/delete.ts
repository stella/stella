import { Result } from "better-result";
import * as v from "valibot";

import {
  CONFIRMED_INVOICE_REMOVAL_TYPES,
  INVOICE_REMOVAL_REASON_MAX_CHARS,
} from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { deleteInvoiceAsAllowed } from "@/api/lib/billing/invoice-removal";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isRowStillReferenced } from "@/api/lib/pg-error";

const invoiceParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
});

// A never-issued draft is deleted with no body at all.
const deleteInvoiceBodySchema = v.optional(
  v.strictObject({
    reason: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(INVOICE_REMOVAL_REASON_MAX_CHARS),
        v.description(
          "Why an issued invoice is withdrawn; required unless it was never issued, and kept in the audit log",
        ),
      ),
    ),
    confirm: v.optional(
      v.pipe(
        v.picklist(CONFIRMED_INVOICE_REMOVAL_TYPES),
        v.description(
          "The removal the user confirmed, from invoices.get removal.type; required unless the invoice was never issued",
        ),
      ),
    ),
  }),
);

const deleteInvoice = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Delete an invoice as its removal (read with invoices.get) allows, " +
      "returning every time entry and expense on it to approved, unbilled " +
      "status. For an invoice that replaces a corrected one, workOnRemoval " +
      "(invoices.get) says what happens to the work billed on the original. " +
      "A never-issued draft is deleted outright. An issued invoice " +
      "needs reason and confirm set to its removal.type: deletable-unsent " +
      "(no delivery recorded in stella) or deletable-sent-non-vat (the " +
      "client has it; it was issued as a non-VAT payer's invoice, and its " +
      "payments must be voided first). " +
      "Its number is released: numberRelease next_reuses means the next " +
      "finalize reuses it, later_reuses that a later one may, still_used " +
      "that another invoice of the seller has it too, gap that the series " +
      "never gives it again. A VAT payer's " +
      "delivered invoice is refused with invoice_correction_required: use " +
      "invoices.corrections.create. Anything else is refused with invoice_removal_blocked " +
      "and a hint naming the step that clears it.",
    permissions: { invoice: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: invoiceRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    params: invoiceParamsSchema,
    body: deleteInvoiceBodySchema,
  },
  async function* ({
    safeDb,
    user,
    session,
    workspaceId,
    params,
    body,
    recordAuditEvent,
  }) {
    const result = await resultTx(
      safeDb,
      async (tx) =>
        await deleteInvoiceAsAllowed(tx, {
          actorUserId: user.id,
          organizationId: session.activeOrganizationId,
          workspaceId,
          invoiceId: params.invoiceId,
          request: body ?? {},
          now: new Date(),
          recordAuditEvent,
        }),
    );
    // A record this caller cannot see may still reference the invoice.
    if (result.isErr() && isRowStillReferenced(result.error)) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_removal_blocked",
          message: "Another record still references this invoice",
          hint: "A credit note or a final invoice in a matter you cannot open refers to it; ask someone with access to that matter to remove the reference first.",
        }),
      );
    }
    const deleted = yield* result;
    return Result.ok(deleted);
  },
);

export default deleteInvoice;
