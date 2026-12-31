import { Result } from "better-result";

import {
  BILLING_MATTER_READ_PERMISSION,
  withBillingRead,
} from "@stll/permissions";

import { resultTx } from "@/api/db/safe-db";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { instructedInvoiceBody } from "@/api/lib/billing/invoice-create-contract";
import {
  createDraftInvoice,
  createInvoiceInput,
  invoiceCreationError,
} from "@/api/lib/billing/invoice-create-operation";
import { createdInvoiceMoneyResponse } from "@/api/lib/billing/response-schemas";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { hasMemberPermission } from "@/api/lib/permission-authorization";

const createInstructedInvoice = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    idempotency: { type: "replay" },
    moneyResponse: createdInvoiceMoneyResponse,
    description:
      "Save a single-matter domestic CZK draft requesting cash or card. Review the method. Set xml to unavailable to acknowledge that some XML formats cannot preserve the payment method or reference. Neither a payment nor bank details are recorded. Review invoices.get before issuing with finalize_with_payment_instruction.",
    permissions: withBillingRead({ invoice: ["create"] }),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    realtime: invoiceRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "billing_admin",
      consumesServices: false,
    },
    body: instructedInvoiceBody,
    aggregateMutation: {
      type: "independent",
      reason:
        "Creates a new draft without changing an existing invoice. The shared creation transaction locks timer owners before the matter and selected entries, checks the billing arrangement and claims unbilled work for the new invoice.",
    },
  },
  async function* ({
    safeDb,
    user,
    memberRole,
    session,
    workspaceId,
    body,
    recordAuditEvent,
  }) {
    if (!hasMemberPermission(memberRole, BILLING_MATTER_READ_PERMISSION)) {
      return Result.err(
        new HandlerError({ status: 403, message: "Forbidden" }),
      );
    }
    const result = yield* Result.await(
      resultTx(
        safeDb,
        async (tx) =>
          await createDraftInvoice(tx, {
            actorUserId: user.id,
            memberRole,
            organizationId: session.activeOrganizationId,
            workspaceId,
            body: createInvoiceInput(body),
            recordAuditEvent,
          }),
      ).then((txResult) => txResult.mapError(invoiceCreationError)),
    );
    return Result.ok(result);
  },
);

export default createInstructedInvoice;
