import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import { invoiceSends } from "@/api/db/schema";
import type { InvoiceSendDeliveryStatus } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionLifecycle } from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export type InvoiceSendDeliveryOutcome = Exclude<
  InvoiceSendDeliveryStatus,
  "pending"
>;

/**
 * The sends that may have put an invoice in a recipient's hands. A pending
 * send may have left before its outcome was recorded; a failed one reached
 * no recipient and its link is revoked with it.
 */
export const INVOICE_SEND_REACHING_STATUSES = [
  "pending",
  "delivered",
  "partial",
] as const satisfies readonly InvoiceSendDeliveryStatus[];

// A new delivery status must be classified as reaching a recipient or not.
true satisfies Exclude<
  InvoiceSendDeliveryStatus,
  (typeof INVOICE_SEND_REACHING_STATUSES)[number] | "failed"
> extends never
  ? true
  : never;

type CompleteInvoiceSendDeliveryOptions = {
  sendId: SafeId<"invoiceSend">;
  invoiceId: SafeId<"invoice">;
  deliveryStatus: InvoiceSendDeliveryOutcome;
  failedRecipients: string[];
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/** Complete one attempt and its audit together; failed attempts revoke their link atomically. */
export const completeInvoiceSendDelivery = async (
  tx: Transaction,
  options: CompleteInvoiceSendDeliveryOptions,
): Promise<Result<void, HandlerError>> => {
  const completed = await transitionLifecycle({
    tx,
    spec: TRANSITIONS.invoiceSends,
    id: options.sendId,
    moves: {
      deliveryStatus: { from: ["pending"], to: options.deliveryStatus },
    },
    set: {
      failedRecipients: options.failedRecipients,
      ...(options.deliveryStatus === "failed"
        ? {
            revokedAt: sql`coalesce(${invoiceSends.revokedAt}, ${options.now})`,
          }
        : {}),
    },
    recordTransitionAuditEvent: async (auditTx) => {
      await options.recordAuditEvent(auditTx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
        resourceId: options.invoiceId,
        changes: {
          emailDelivery: { old: "pending", new: options.deliveryStatus },
        },
        metadata: {
          invoiceSendId: options.sendId,
          failedRecipients: options.failedRecipients,
        },
      });
    },
  });
  switch (completed.type) {
    case "transitioned":
      return Result.ok(undefined);
    case "stale":
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_send_state_changed",
          message: "The invoice email delivery state changed before completion",
        }),
      );
    default:
      completed satisfies never;
      return panic("Unhandled invoice send completion result");
  }
};
