import { panic, Result } from "better-result";
import { and, count, eq, gt, sql } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_SEND_LIMITS } from "@stll/api-contract";
import { classifyFailure } from "@stll/errors";
import { Temporal } from "@stll/time";

import { organization } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import {
  INVOICE_STATUS,
  INVOICE_STATUSES,
  invoices,
  invoiceSends,
} from "@/api/db/schema";
import type { InvoiceStatus } from "@/api/db/schema";
import {
  readRepeatedSend,
  reusedRequestError,
  undeliveredEmailError,
  withdrawnLinkError,
} from "@/api/handlers/invoices/sends/repeated-send";
import { sendFinalizedInvoice } from "@/api/handlers/invoices/transition";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  createInvoiceLinkToken,
  hashInvoiceLinkToken,
  INVOICE_SENDS_PER_INVOICE_PER_DAY,
  INVOICE_SENDS_PER_ORGANIZATION_PER_DAY,
  invoiceLinkUrl,
} from "@/api/lib/billing/invoice-links";
import {
  invoiceAmountDue,
  invoiceCreditedAmountSql,
  invoicePaidAmountSql,
} from "@/api/lib/billing/invoice-payments";
import type { AmountDue } from "@/api/lib/billing/invoice-payments";
import {
  layOutInvoiceDocument,
  loadedInvoiceLedger,
  loadInvoiceDocument,
} from "@/api/lib/billing/invoice-pdf/document";
import {
  createInvoiceFormatters,
  requestsPayment,
} from "@/api/lib/billing/invoice-pdf/render-helpers";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import { INVOICE_SEND_COMPLETION } from "@/api/lib/billing/invoice-send-completion";
import { completeInvoiceSendDelivery } from "@/api/lib/billing/invoice-send-delivery";
import type { InvoiceSendDeliveryOutcome } from "@/api/lib/billing/invoice-send-delivery";
import { revokeLiveInvoiceSends } from "@/api/lib/billing/invoice-send-revocation";
import { readInvoiceEmailSender } from "@/api/lib/billing/invoice-send-sender";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import {
  lockInvoiceInStatus,
  lockInvoiceSendDelivery,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  isTransactionalEmailConfigured,
  sendInvoiceLinkEmail,
} from "@/api/lib/email/email";
import { emailAddressSchema } from "@/api/lib/email/normalized-email";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isOrganizationFeatureEnabled } from "@/api/lib/feature-access/organization";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { readOrganizationTimeZone } from "@/api/lib/organization-time-zone";
import { admitInvoiceEmail } from "@/api/lib/rate-limit/invoice-email-admission";
import { isLocalDevOpen } from "@/api/runtime-mode";

/** Issued documents only: a draft has no number, a void one is not owed. */
const SENDABLE_STATUSES = [
  INVOICE_STATUS.FINALIZED,
  INVOICE_STATUS.SENT,
  INVOICE_STATUS.PAID,
] as const satisfies readonly InvoiceStatus[];

const isSendable = (status: InvoiceStatus) =>
  SENDABLE_STATUSES.some((sendable) => sendable === status);

const recipientSchema = v.pipe(
  v.string(),
  v.trim(),
  v.maxLength(254),
  emailAddressSchema,
);

const sendInvoiceBody = v.strictObject({
  requestId: v.optional(
    v.pipe(
      resourceIdSchema("invoiceSend"),
      v.description(
        "A UUID you generate for this send; it becomes the send's id. Repeat it to retry after a lost reply without emailing twice.",
      ),
    ),
  ),
  recipients: v.pipe(
    v.array(recipientSchema),
    v.minLength(INVOICE_SEND_LIMITS.minRecipients),
    v.maxLength(INVOICE_SEND_LIMITS.maxRecipients),
    v.transform((addresses) => [...new Set(addresses)]),
    v.description(
      "Addresses to email the link to, at most 10. Nothing goes to an address not named here.",
    ),
  ),
  message: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(INVOICE_SEND_LIMITS.messageMaxChars),
      v.description("A short note shown in the email."),
    ),
  ),
});

export type InvoiceLinkMessage = Parameters<typeof sendInvoiceLinkEmail>[0];

/** Delivers one email; rejects when the provider refuses it. */
type InvoiceLinkDelivery = (message: InvoiceLinkMessage) => Promise<void>;

type SendInvoiceDependencies = {
  deliver: InvoiceLinkDelivery;
  isDeliveryConfigured: () => boolean;
  admitEmail: typeof admitInvoiceEmail;
};

/**
 * The configured transport. Local development without a provider accepts
 * delivery without writing the bearer credential to diagnostic output.
 */
const deliverInvoiceLink: InvoiceLinkDelivery = async (message) => {
  if (!isTransactionalEmailConfigured() && isLocalDevOpen()) {
    return;
  }
  await sendInvoiceLinkEmail(message);
};

const isInvoiceDeliveryConfigured = () =>
  isTransactionalEmailConfigured() || isLocalDevOpen();

// A refused recipient is recorded on the send and shown to the firm.
const invoiceEmailNotDelivered = failureSink({
  event: "invoice_send.email_not_delivered",
  expected: [],
});

const sendLimitError = (scope: "invoice" | "organization") =>
  new HandlerError({
    status: 429,
    code: "invoice_send_limit",
    message:
      scope === "invoice"
        ? `This invoice was already sent ${INVOICE_SENDS_PER_INVOICE_PER_DAY} times in the last 24 hours`
        : `Your organization sent ${INVOICE_SENDS_PER_ORGANIZATION_PER_DAY} invoice emails in the last 24 hours`,
    hint: "Try again later, or download the PDF and send it yourself.",
  });

const organizationSendCountRowSchema = v.object({
  sends: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  ),
});

const organizationSendCount = (rows: unknown[]) =>
  v.parse(organizationSendCountRowSchema, rows.at(0)).sends;

/** The send limits, read after taking the organization capacity and invoice locks. */
const sendLimitReached = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
) => {
  // The rolling day by the database clock, which stamped the earlier sends.
  const since = sql`now() - interval '1 day'`;
  const [perInvoice] = await tx
    .select({ sends: count() })
    .from(invoiceSends)
    .where(
      and(
        eq(invoiceSends.invoiceId, invoiceId),
        gt(invoiceSends.createdAt, since),
      ),
    );
  if (
    v.parse(organizationSendCountRowSchema, perInvoice).sends >=
    INVOICE_SENDS_PER_INVOICE_PER_DAY
  ) {
    return sendLimitError("invoice");
  }
  // Counts the whole organization, matters this member cannot read included.
  const perOrganization = organizationSendCount(
    executedRows(
      await tx.execute(
        sql`SELECT invoice_sends_organization_count(${since}) AS sends`,
      ),
    ),
  );
  if (perOrganization >= INVOICE_SENDS_PER_ORGANIZATION_PER_DAY) {
    return sendLimitError("organization");
  }
  return null;
};

type LockedInvoice = NonNullable<
  Awaited<ReturnType<typeof lockInvoiceInStatus>>
>;

export type PreparedSend = {
  sendId: SafeId<"invoiceSend">;
  expiresAt: Date;
  replyTo: string;
  firmName: string;
  timeZone: string;
  amountDue: AmountDue;
  invoice: LockedInvoice & { invoiceNumber: string };
};

type PrepareSendOptions = {
  /** The caller's id for the send; a repeat of it never reaches here. */
  requestId?: SafeId<"invoiceSend"> | undefined;
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  recipients: string[];
  message: string | null;
  tokenHash: string;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

const refuseUnsendable = async (
  tx: Transaction,
  { invoiceId, workspaceId }: PrepareSendOptions,
) => {
  const current = await tx.query.invoices.findFirst({
    where: {
      id: { eq: invoiceId },
      RAW: (table) => invoiceInMatter(table, workspaceId),
    },
    columns: { status: true },
  });
  if (!current) {
    return new HandlerError({
      status: 404,
      code: "not_found",
      message: "Invoice not found",
    });
  }
  return isSendable(current.status)
    ? null
    : new HandlerError({
        status: 409,
        code: "invoice_not_sendable",
        message: `A ${current.status} invoice cannot be sent`,
        hint: "Finalize the draft first; a void invoice is never sent.",
      });
};

/** Orders every send of the organization, a repeated one after its first. */
const lockSendCapacity = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const capacity = await withAggregateLock({
    tx,
    aggregate: "invoiceSendCapacity",
    id: { organizationId },
  });
  if (capacity.status !== "locked") {
    panic(
      `The invoice-send capacity lock was not acquired: ${capacity.status}`,
    );
  }
};

const invoiceChangedError = () =>
  new HandlerError({
    status: 409,
    code: "invoice_changed",
    message: "The invoice changed while it was being sent",
    hint: "Reload the invoice and send it again.",
  });

/** Validation is repeated under the same locks after the external quota reservation. */
const validateInvoiceSend = async (
  tx: Transaction,
  options: PrepareSendOptions,
) => {
  await lockSendCapacity(tx, options.organizationId);
  const unsendable = await refuseUnsendable(tx, options);
  if (unsendable !== null) {
    return Result.err(unsendable);
  }
  const locked = await lockInvoiceInStatus(tx, {
    invoiceId: options.invoiceId,
    workspaceId: options.workspaceId,
    status: [...SENDABLE_STATUSES],
    matterLocks: { type: "acquire" },
  });
  if (!locked || locked.invoiceNumber === null) {
    return Result.err(invoiceChangedError());
  }
  const limit = await sendLimitReached(tx, options.invoiceId);
  if (limit !== null) {
    return Result.err(limit);
  }
  const document = await loadInvoiceDocument(tx, options);
  if (document === null) {
    return Result.err(invoiceChangedError());
  }
  const page = layOutInvoiceDocument(document, loadedInvoiceLedger(document));
  if (page.isErr()) {
    return Result.err(page.error);
  }
  const sender = await readInvoiceEmailSender(tx, {
    organizationId: options.organizationId,
    userId: options.userId,
    sellerProfileId: locked.sellerProfileId,
  });
  if (sender.isErr()) {
    return Result.err(sender.error);
  }
  return Result.ok({
    invoice: { ...locked, invoiceNumber: locked.invoiceNumber },
    ...sender.value,
  });
};

/** Record the send under the validation locks before any transport starts. */
export const prepareInvoiceSend = async (
  tx: Transaction,
  options: PrepareSendOptions,
): Promise<Result<PreparedSend, HandlerError>> => {
  const validated = await validateInvoiceSend(tx, options);
  if (validated.isErr()) {
    return Result.err(validated.error);
  }
  const { invoice: locked, firmName, replyTo } = validated.value;
  const sendId = options.requestId ?? createSafeId<"invoiceSend">();
  const [inserted] = await tx
    .insert(invoiceSends)
    .values({
      id: sendId,
      organizationId: options.organizationId,
      invoiceId: options.invoiceId,
      sentByUserId: options.userId,
      recipients: options.recipients,
      message: options.message,
      language: locked.language,
      replyTo,
      tokenHash: options.tokenHash,
    })
    // Only an id row security hides from this caller can still collide here.
    .onConflictDoNothing({ target: invoiceSends.id })
    .returning({ expiresAt: invoiceSends.expiresAt });
  if (inserted === undefined) {
    return Result.err(reusedRequestError());
  }
  const { expiresAt } = inserted;
  await options.recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
    resourceId: options.invoiceId,
    changes: { sentTo: { old: null, new: options.recipients } },
    metadata: {
      invoiceSendId: sendId,
      replyTo,
      expiresAt: expiresAt.toISOString(),
    },
  });
  const [paymentRow] = await tx
    .select({
      totalAmount: invoices.totalAmount,
      paidAmount: invoicePaidAmountSql(invoices),
      creditedAmount: invoiceCreditedAmountSql(invoices),
    })
    .from(invoices)
    .where(eq(invoices.id, options.invoiceId));
  if (paymentRow === undefined) {
    return panic("Locked invoice disappeared while preparing its email");
  }
  return Result.ok({
    amountDue: invoiceAmountDue(paymentRow),
    sendId,
    expiresAt,
    replyTo,
    firmName: firmName === "" ? locked.invoiceNumber : firmName,
    timeZone: await readOrganizationTimeZone(tx, options.organizationId),
    invoice: { ...locked, invoiceNumber: locked.invoiceNumber },
  });
};

/**
 * The answer to a repeated request, or null when this is a new send. The
 * caller holds the capacity lock.
 */
const findRepeatedSend = async (
  tx: Transaction,
  { requestId, ...options }: PrepareSendOptions,
) => {
  if (requestId === undefined) {
    return Result.ok(null);
  }
  return await readRepeatedSend(tx, { requestId, ...options });
};

/** The email every recipient gets, in the invoice's language. */
const emailFor = (
  prepared: PreparedSend,
  link: string,
  message: string | null,
): Omit<InvoiceLinkMessage, "to"> => {
  const { invoice } = prepared;
  const { money, date } = createInvoiceFormatters({
    currency: invoice.currency,
    locale: invoice.language,
  });
  const owed =
    invoice.status !== INVOICE_STATUS.PAID &&
    requestsPayment({
      documentType: invoice.documentType,
      amountMinor: prepared.amountDue,
    });
  return {
    replyTo: prepared.replyTo,
    lang: invoice.language,
    documentType: invoice.documentType,
    invoiceNumber: invoice.invoiceNumber,
    firmName: prepared.firmName,
    amountDue: owed ? money(prepared.amountDue) : null,
    dueDate: owed && invoice.dueDate !== null ? date(invoice.dueDate) : null,
    // The last day the link opens, in the firm's own time zone.
    expiresOn: date(
      Temporal.Instant.fromEpochMilliseconds(prepared.expiresAt.getTime())
        .toZonedDateTimeISO(prepared.timeZone)
        .toPlainDate()
        .toString(),
    ),
    message,
    link,
  };
};

type DeliverAllOptions = {
  deliver: InvoiceLinkDelivery;
  email: Omit<InvoiceLinkMessage, "to">;
  recipients: readonly string[];
  organizationId: SafeId<"organization">;
};

/** One email per recipient, checking current organization authority at delivery. */
const deliverAll = async ({
  deliver,
  email,
  recipients,
  organizationId,
}: DeliverAllOptions) => {
  const outcomes = await Promise.all(
    recipients.map(async (to) => {
      if (
        !isOrganizationFeatureEnabled({
          featureId: "invoice-links",
          organizationId,
        })
      ) {
        return { to, delivered: false };
      }
      const sent = await Result.tryPromise(
        async () => await deliver({ ...email, to }),
      );
      if (sent.isErr()) {
        observeFailure(sent.error, { sink: invoiceEmailNotDelivered });
      }
      return { to, delivered: sent.isOk() };
    }),
  );
  return outcomes.filter((outcome) => !outcome.delivered).map(({ to }) => to);
};

const deliveryStatusOf = (
  failed: readonly string[],
  recipients: readonly string[],
): InvoiceSendDeliveryOutcome => {
  if (failed.length === 0) {
    return "delivered";
  }
  return failed.length === recipients.length ? "failed" : "partial";
};

type RecordDeliveryOptions = {
  actorUserId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  prepared: PreparedSend;
  failed: string[];
  deliveryStatus: InvoiceSendDeliveryOutcome;
  invoiceId: SafeId<"invoice">;
  workspaceId: SafeId<"workspace">;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

type RecordedDelivery =
  | { type: "withdrawn"; status: InvoiceStatus }
  | {
      type: "completed";
      status: InvoiceStatus;
      deliveryStatus: InvoiceSendDeliveryOutcome;
    };

/** Complete under both locks; invoice reissue cannot restore a send's authority. */
const recordDelivery = async (
  tx: Transaction,
  options: RecordDeliveryOptions,
): Promise<Result<RecordedDelivery, HandlerError>> => {
  const current = await lockInvoiceInStatus(tx, {
    invoiceId: options.invoiceId,
    workspaceId: options.workspaceId,
    status: INVOICE_STATUSES,
    matterLocks: { type: "acquire" },
  });
  if (current === undefined) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_changed",
        message: "The invoice disappeared while its email was being delivered",
      }),
    );
  }
  const send = await lockInvoiceSendDelivery(tx, {
    invoiceId: current.id,
    organizationId: options.organizationId,
    sendId: options.prepared.sendId,
  });
  if (send === undefined) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_link_unavailable",
        message: "The invoice link disappeared before delivery completed",
      }),
    );
  }
  const decision =
    INVOICE_SEND_COMPLETION[current.status][
      send.revokedAt === null ? "live" : "revoked"
    ][send.deliveryStatus][options.deliveryStatus];
  switch (decision.type) {
    case "withdraw": {
      await revokeLiveInvoiceSends(tx, {
        organizationId: options.organizationId,
        invoiceId: options.invoiceId,
        actorUserId: options.actorUserId,
        now: options.now,
        recordAuditEvent: options.recordAuditEvent,
        target: { type: "send", sendId: options.prepared.sendId },
      });
      switch (decision.previousDelivery) {
        case "pending": {
          const completed = await completeInvoiceSendDelivery(tx, {
            sendId: options.prepared.sendId,
            invoiceId: options.invoiceId,
            deliveryStatus: "failed",
            failedRecipients: options.failed,
            now: options.now,
            recordAuditEvent: options.recordAuditEvent,
          });
          if (completed.isErr()) {
            return Result.err(completed.error);
          }
          break;
        }
        case "terminal":
          break;
        default:
          decision satisfies never;
          return panic("Unhandled withdrawn invoice send state");
      }
      await options.recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
        resourceId: options.invoiceId,
        metadata: {
          invoiceSendId: options.prepared.sendId,
          linkDeliveryStatus: "withdrawn",
          transportDeliveryStatus: options.deliveryStatus,
        },
      });
      // This outcome must commit before the handler reports that the link is unusable.
      return Result.ok({ type: "withdrawn", status: current.status });
    }
    case "stale":
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_send_state_changed",
          message: "The invoice email delivery state changed before completion",
        }),
      );
    case "advance": {
      const sent = await sendFinalizedInvoice(tx, {
        actorUserId: options.actorUserId,
        invoiceId: options.invoiceId,
        now: options.now,
        organizationId: options.organizationId,
        recordAuditEvent: options.recordAuditEvent,
        workspaceId: options.workspaceId,
      });
      if (sent.isErr()) {
        return Result.err(sent.error);
      }
      break;
    }
    case "complete":
      break;
    case "fail":
      break;
    default:
      decision satisfies never;
      return panic("Unhandled invoice send completion decision");
  }
  const deliveryStatus =
    decision.type === "fail" ? "failed" : decision.deliveryStatus;
  const completed = await completeInvoiceSendDelivery(tx, {
    sendId: options.prepared.sendId,
    invoiceId: options.invoiceId,
    deliveryStatus,
    failedRecipients: options.failed,
    now: options.now,
    recordAuditEvent: options.recordAuditEvent,
  });
  if (completed.isErr()) {
    return Result.err(completed.error);
  }
  const [after] = await tx
    .select({ status: invoices.status })
    .from(invoices)
    .where(eq(invoices.id, options.invoiceId));
  return Result.ok({
    type: "completed",
    status:
      after?.status ??
      panic("A locked invoice disappeared during email completion"),
    deliveryStatus,
  });
};

// Email leaves between committed database phases, so a response receipt cannot
// cover it; the send row, created under the caller's requestId, is the receipt.
const config = {
  effect: "write",
  contract: "patch",
  featureAccess: { featureId: "invoice-links", type: "required" },
  description:
    "Email an issued invoice to the given addresses as a secure stella link to view and download it. Replies go to the seller email when it belongs to a verified current organization member, otherwise the sender's verified email. A finalized invoice becomes sent. Refused for drafts and void invoices. Each send makes a new link; see invoices.sends.list. Resending the same requestId returns the send it already made and emails nobody.",
  permissions: { invoice: ["update"] },
  // It emails people outside stella, so demo and review accounts cannot.
  accountAccess: ACCOUNT_ACCESS.accountControl,
  realtime: invoiceRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "billing_admin",
    consumesServices: false,
    confirmation: "required",
  },
  params: workspaceParams({ invoiceId: resourceIdSchema("invoice") }),
  body: sendInvoiceBody,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["invoiceSendCapacity", "workspace"],
  },
} satisfies WorkspaceHandlerConfig;

export const createSendInvoice = ({
  deliver = deliverInvoiceLink,
  isDeliveryConfigured = isInvoiceDeliveryConfigured,
  admitEmail = admitInvoiceEmail,
}: Partial<SendInvoiceDependencies> = {}) =>
  createSafeHandler(
    config,
    async function* ({
      safeDb,
      user,
      session,
      workspaceId,
      params,
      body,
      recordAuditEvent,
    }) {
      if (!isDeliveryConfigured()) {
        return Result.err(
          classifyFailure(
            new HandlerError({
              status: 503,
              code: "email_unavailable",
              message: "Email delivery is not configured on this server",
              hint: "Download the PDF and send it yourself, or ask the administrator to configure outgoing email.",
            }),
            "invoice_email_unconfigured",
          ),
        );
      }
      const now = new Date();
      const firm = yield* Result.await(
        safeDb(async (tx) =>
          (
            await tx
              .select({ createdAt: organization.createdAt })
              .from(organization)
              .where(eq(organization.id, session.activeOrganizationId))
              .limit(1)
          ).at(0),
        ),
      );
      if (firm === undefined) {
        return Result.err(
          classifyFailure(
            new HandlerError({
              status: 404,
              code: "not_found",
              message: "Organization not found",
            }),
            "not_found",
          ),
        );
      }
      const token = createInvoiceLinkToken();
      const message =
        body.message === undefined || body.message === "" ? null : body.message;
      const prepareOptions = {
        requestId: body.requestId,
        invoiceId: params.invoiceId,
        workspaceId,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        recipients: body.recipients,
        message,
        tokenHash: hashInvoiceLinkToken(token),
        now,
        recordAuditEvent,
      };
      // All business checks precede shared quota I/O. Locks end before Redis;
      // preparation rechecks them so a concurrent edit or send cannot slip through.
      const repeated = yield* Result.await(
        resultTx(safeDb, async (tx) => {
          await lockSendCapacity(tx, session.activeOrganizationId);
          const found = await findRepeatedSend(tx, prepareOptions);
          if (found.isErr() || found.value !== null) {
            return found;
          }
          const validated = await validateInvoiceSend(tx, prepareOptions);
          return validated.isErr() ? Result.err(validated.error) : found;
        }),
      );
      if (repeated !== null) {
        return Result.ok(repeated);
      }
      const reservation = yield* Result.await(
        admitEmail({
          organizationId: session.activeOrganizationId,
          userId: user.id,
          organizationCreatedAt: firm.createdAt,
          recipientCount: body.recipients.length,
          now,
        }),
      );
      const execution: { phase: "waiting" | "started" } = { phase: "waiting" };
      try {
        const reserved = yield* Result.await(
          resultTx(safeDb, async (tx) => {
            // The first request can record its send while this one waits.
            await lockSendCapacity(tx, session.activeOrganizationId);
            const found = await findRepeatedSend(tx, prepareOptions);
            if (found.isErr()) {
              return Result.err(found.error);
            }
            if (found.value !== null) {
              return Result.ok({
                type: "repeated" as const,
                answer: found.value,
              });
            }
            const fresh = await prepareInvoiceSend(tx, prepareOptions);
            return fresh.isErr()
              ? Result.err(fresh.error)
              : Result.ok({ type: "prepared" as const, send: fresh.value });
          }),
        );
        if (reserved.type === "repeated") {
          return Result.ok(reserved.answer);
        }
        const prepared = reserved.send;
        const email = emailFor(prepared, invoiceLinkUrl(token), message);
        execution.phase = "started";
        const failed = await deliverAll({
          deliver,
          email,
          recipients: body.recipients,
          organizationId: session.activeOrganizationId,
        });
        const deliveryStatus = deliveryStatusOf(failed, body.recipients);
        const recorded = yield* Result.await(
          resultTx(
            safeDb,
            async (tx) =>
              await recordDelivery(tx, {
                actorUserId: user.id,
                organizationId: session.activeOrganizationId,
                prepared,
                failed,
                deliveryStatus,
                invoiceId: params.invoiceId,
                workspaceId,
                now: new Date(),
                recordAuditEvent,
              }),
          ),
        );
        switch (recorded.type) {
          case "withdrawn":
            return Result.err(withdrawnLinkError());
          case "completed":
            break;
          default:
            recorded satisfies never;
            return panic("Unhandled recorded invoice delivery");
        }
        if (recorded.deliveryStatus === "failed") {
          return Result.err(undeliveredEmailError());
        }
        return Result.ok({
          id: prepared.sendId,
          deliveryStatus: recorded.deliveryStatus,
          failedRecipients: failed,
          replyTo: prepared.replyTo,
          expiresAt: prepared.expiresAt.toISOString(),
          invoiceStatus: recorded.status,
        });
      } finally {
        if (execution.phase === "waiting") {
          await reservation.release();
        } else {
          await reservation.commit();
        }
      }
    },
  );

const sendInvoice = createSendInvoice();

export default sendInvoice;
