import { Result } from "better-result";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";

import { resultTx } from "@/api/db/safe-db";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { correctInvoiceAsAllowed } from "@/api/lib/billing/invoice-removal";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const invoiceParamsSchema = v.strictObject({
  workspaceId: resourceIdSchema("workspace"),
  invoiceId: resourceIdSchema("invoice"),
});

const correctInvoiceBodySchema = v.strictObject({
  creditNoteDate: v.pipe(
    apiDateSchema,
    v.description("Issue date of the credit note: the user's local today"),
  ),
});

const createInvoiceCorrection = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Correct a VAT payer's invoice that already reached the client (its " +
      "removal.type from invoices.get is correct-only): creates a draft " +
      "credit note crediting the amount of every line (the work stays " +
      "billed) and a draft replacement invoice with the original's buyer, " +
      "dates, currency and lines as editable manual lines, whose " +
      "correctsInvoiceId names the original. Finalize the credit note first, " +
      "then edit and finalize the replacement, both with " +
      "invoices.transition. workOnRemoval from " +
      "invoices.get says where the work goes if the replacement is deleted " +
      "or voided. Returns creditNoteId and " +
      "replacementInvoiceId. Any other invoice is refused: delete it with " +
      "invoices.delete, or follow the hint of invoice_removal_blocked.",
    permissions: { invoice: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: invoiceRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    params: invoiceParamsSchema,
    body: correctInvoiceBodySchema,
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["workspace"],
    },
  },
  async function* ({
    safeDb,
    user,
    memberRole,
    session,
    workspaceId,
    params,
    body,
    recordAuditEvent,
  }) {
    const corrected = yield* Result.await(
      resultTx(
        safeDb,
        async (tx) =>
          await correctInvoiceAsAllowed(tx, {
            actorUserId: user.id,
            memberRole,
            organizationId: session.activeOrganizationId,
            workspaceId,
            invoiceId: params.invoiceId,
            creditNoteDate: body.creditNoteDate,
            recordAuditEvent,
          }),
      ),
    );
    return Result.ok(corrected);
  },
);

export default createInvoiceCorrection;
