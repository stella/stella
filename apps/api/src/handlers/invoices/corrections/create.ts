import { Result } from "better-result";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { classifyFailure } from "@stll/errors";

import { resultTx } from "@/api/db/safe-db";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { correctInvoiceAsAllowed } from "@/api/lib/billing/invoice-removal";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";

/**
 * The replaced unique index, which also counts voided replacements. It is
 * dropped online after a rollout, so until then it refuses a second one.
 * Remove this with its `replacements` entry.
 */
const ANY_REPLACEMENT_INDEX = "invoices_corrects_invoice_idx";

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
      "correctsInvoiceId names the original. Edit the replacement, then " +
      "finalize both with invoices.transition. workOnRemoval from " +
      "invoices.get says where the work goes if the replacement is deleted " +
      "or voided; once it is, the invoice can be corrected again when no " +
      "issued credit note credits it. Returns creditNoteId and " +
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
    const result = await resultTx(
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
    );
    const corrected = yield* result.mapError((error) =>
      isPgConstraintError(
        error,
        PG_ERROR.UNIQUE_VIOLATION,
        ANY_REPLACEMENT_INDEX,
      )
        ? classifyFailure(
            new HandlerError({
              status: 503,
              code: "service_unavailable",
              message:
                "This invoice cannot be corrected again yet: a database update is still running",
              hint: "Nothing was created. Try again later.",
              cause: error,
            }),
            "schema_change_pending",
          )
        : error,
    );
    return Result.ok(corrected);
  },
);

export default createInvoiceCorrection;
