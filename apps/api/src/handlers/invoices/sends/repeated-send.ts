import { panic, Result } from "better-result";
import { eq, sql } from "drizzle-orm";

import {
  IDEMPOTENCY_IN_PROGRESS_CODE,
  IDEMPOTENCY_KEY_REUSED_CODE,
} from "@stll/api-contract";
import { classifyFailure } from "@stll/errors";

import type { Transaction } from "@/api/db/root";
import { invoiceSends } from "@/api/db/schema";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import type { SafeId } from "@/api/lib/branded-types";
import { EMAIL_DELIVERY_MAX_MS } from "@/api/lib/email/email";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const withdrawnLinkError = () =>
  new HandlerError({
    status: 409,
    code: "invoice_link_withdrawn",
    message:
      "The invoice link was withdrawn before delivery completed and cannot be used.",
    hint: "Reload the invoice and send a new link, with a new requestId if you use one.",
  });

export const undeliveredEmailError = () =>
  classifyFailure(
    new HandlerError({
      status: 502,
      code: "invoice_email_failed",
      message: "The email could not be delivered to any recipient",
      hint: "Check the addresses and send again, with a new requestId if you use one; the link was not activated.",
      retryable: true,
    }),
    "upstream_unavailable",
  );

const unknownOutcomeError = () =>
  new HandlerError({
    status: 409,
    code: "invoice_send_outcome_unknown",
    message:
      "Delivery of this invoice email stopped before its outcome was recorded; the recipients may have it.",
    hint: "Ask the recipients or check invoices.sends.list. To email them again, use a new requestId.",
  });

export const reusedRequestError = () =>
  new HandlerError({
    status: 422,
    code: IDEMPOTENCY_KEY_REUSED_CODE,
    message: "This requestId was already used for a different send.",
    hint: "Use a new requestId for a new send.",
  });

type RepeatedSendOptions = {
  requestId: SafeId<"invoiceSend">;
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recipients: readonly string[];
  message: string | null;
};

/**
 * What the send this request already made came to, or null for a new one.
 * The send row is the receipt: it commits before the first email leaves, so
 * a repeat finds it even while the first request is still delivering. Read
 * it under the capacity lock, which orders a repeat after that commit.
 */
export const readRepeatedSend = async (
  tx: Transaction,
  options: RepeatedSendOptions,
) => {
  const send = (
    await tx
      .select({
        id: invoiceSends.id,
        invoiceId: invoiceSends.invoiceId,
        sentByUserId: invoiceSends.sentByUserId,
        recipients: invoiceSends.recipients,
        message: invoiceSends.message,
        deliveryStatus: invoiceSends.deliveryStatus,
        failedRecipients: invoiceSends.failedRecipients,
        replyTo: invoiceSends.replyTo,
        expiresAt: invoiceSends.expiresAt,
        revokedAt: invoiceSends.revokedAt,
        // By the database clock, which stamped the row.
        deliveryEnded: sql<boolean>`${invoiceSends.createdAt} < now() - (${EMAIL_DELIVERY_MAX_MS} * interval '1 millisecond')`,
      })
      .from(invoiceSends)
      .where(eq(invoiceSends.id, options.requestId))
      .limit(1)
  ).at(0);
  if (send === undefined) {
    return Result.ok(null);
  }
  const invoice = await tx.query.invoices.findFirst({
    where: {
      id: { eq: options.invoiceId },
      RAW: (table) => invoiceInMatter(table, options.workspaceId),
    },
    columns: { status: true },
  });
  if (
    invoice === undefined ||
    send.invoiceId !== options.invoiceId ||
    send.sentByUserId !== options.userId ||
    send.message !== options.message ||
    send.recipients.length !== options.recipients.length ||
    send.recipients.some((to, index) => to !== options.recipients.at(index))
  ) {
    return Result.err(reusedRequestError());
  }
  switch (send.deliveryStatus) {
    case "pending":
      if (send.revokedAt !== null) {
        return Result.err(withdrawnLinkError());
      }
      if (send.deliveryEnded) {
        return Result.err(unknownOutcomeError());
      }
      return Result.err(
        new HandlerError({
          status: 409,
          code: IDEMPOTENCY_IN_PROGRESS_CODE,
          message: "This invoice email is still being delivered.",
          hint: "Check invoices.sends.list before sending again; a new requestId emails the recipients again.",
        }),
      );
    case "failed":
      // A withdrawn link fails without every address having been refused.
      return Result.err(
        send.failedRecipients.length === send.recipients.length
          ? undeliveredEmailError()
          : withdrawnLinkError(),
      );
    case "delivered":
    case "partial":
      return Result.ok({
        id: send.id,
        deliveryStatus: send.deliveryStatus,
        failedRecipients: send.failedRecipients,
        replyTo: send.replyTo,
        expiresAt: send.expiresAt.toISOString(),
        invoiceStatus: invoice.status,
      });
    default:
      send.deliveryStatus satisfies never;
      return panic("Unhandled invoice send delivery status");
  }
};
