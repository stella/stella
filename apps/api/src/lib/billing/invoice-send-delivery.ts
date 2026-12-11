import { panic, Result } from "better-result";
import { and, inArray, or, sql } from "drizzle-orm";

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
 * Statuses whose sends may have put the invoice in a recipient's hands. A
 * pending send may have left before its outcome was recorded.
 */
const REACHING_STATUSES = [
  "pending",
  "delivered",
  "partial",
] as const satisfies readonly InvoiceSendDeliveryStatus[];

/**
 * Statuses whose sends reached a recipient unless every recipient refused
 * them. A send withdrawn during transport is recorded `failed` with only the
 * recipients the provider refused, so the email may still have left.
 */
const REACHING_UNLESS_ALL_REFUSED_STATUSES = [
  "failed",
] as const satisfies readonly InvoiceSendDeliveryStatus[];

// A new delivery status must be classified before it counts as evidence.
true satisfies Exclude<
  InvoiceSendDeliveryStatus,
  | (typeof REACHING_STATUSES)[number]
  | (typeof REACHING_UNLESS_ALL_REFUSED_STATUSES)[number]
> extends never
  ? true
  : never;

/** The sends that may have put their invoice in a recipient's hands. */
export const invoiceSendMayHaveReachedRecipient = () =>
  or(
    inArray(invoiceSends.deliveryStatus, [...REACHING_STATUSES]),
    and(
      inArray(invoiceSends.deliveryStatus, [
        ...REACHING_UNLESS_ALL_REFUSED_STATUSES,
      ]),
      sql`cardinality(${invoiceSends.failedRecipients}) < cardinality(${invoiceSends.recipients})`,
    ),
  );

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
