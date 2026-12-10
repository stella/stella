import { panic, Result } from "better-result";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import type {
  ConfirmedInvoiceRemovalType,
  InvoiceNumberRelease,
  InvoiceRemoval,
  InvoiceRemovalBlocker,
} from "@stll/api-contract";
import { issuerVatStatusOf } from "@stll/invoicing";

import type { Transaction } from "@/api/db/root";
import {
  INVOICE_BILLING_PURPOSE,
  INVOICE_STATUS,
  INVOICE_STATUSES,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoices,
  invoiceSends,
  sellerProfiles,
} from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { recordBillingCapCrossings } from "@/api/lib/billing/arrangements";
import {
  createDraftInvoice,
  createInvoiceInput,
} from "@/api/lib/billing/invoice-create-operation";
import {
  insertInvoiceLines,
  type InvoiceLineDraft,
  matterInvoiceCount,
  matterInvoiceLimitRefusal,
  recalculateInvoiceTotals,
} from "@/api/lib/billing/invoice-lines";
import { hasActiveInvoicePayments } from "@/api/lib/billing/invoice-payments";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import { invoiceSendMayHaveReachedRecipient } from "@/api/lib/billing/invoice-send-delivery";
import {
  previewNumberRelease,
  releaseInvoiceNumber,
} from "@/api/lib/billing/number-series";
import { guardRunningTimeEntries } from "@/api/lib/billing/time-entry-running";
import { creditNoteIssuable } from "@/api/lib/billing/vat-conversion";
import type { SafeId } from "@/api/lib/branded-types";
import { lockInvoiceInStatus } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  releaseInvoiceExpenses,
  releaseInvoiceTimeEntries,
} from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

/** The invoice columns the removal decision reads. */
type RemovalSubject = Pick<
  typeof invoices.$inferSelect,
  | "id"
  | "status"
  | "documentType"
  | "finalizedAt"
  | "sentAt"
  | "invoiceNumber"
  | "sellerProfileId"
  | "workspaceId"
  | "currency"
> & { organizationId: SafeId<"organization"> };

const NEXT_STEPS = {
  active_payments:
    "Void the invoice's payments with invoices.payments.void, then delete it.",
  draft_credit_note:
    "Delete the draft credit note that references this invoice first.",
  issued_credit_note:
    "A credit note already corrects this invoice, so it stays on record. Bill any further change on a new invoice.",
  advance_deducted:
    "A final invoice deducts this advance. While that invoice is a draft, take the advance off it (invoices.update) or delete the draft, then try again; once it is issued, the advance stays on record.",
  credit_note_document:
    "An issued credit note cannot be deleted. Void it with invoices.transition if it made no work billable again.",
  deducts_advances:
    "This invoice deducts advances: issue a credit note for it with invoices.create, then bill a new final invoice.",
  client_invoice:
    "Issue a credit note for it with invoices.create, then compose a new client invoice.",
  voided_tax_document:
    "A voided tax document the client received stays on record; nothing more is needed.",
  negative_lines:
    "A negative line (a discount) cannot be credited automatically. Issue a credit note with invoices.create choosing the amounts to credit, then create the corrected invoice.",
  nothing_to_correct:
    "No line of this invoice still bills an amount; bill any change on a new invoice.",
  foreign_currency_credit_note:
    "A credit note matches its original's currency, and one stating VAT in a currency other than the seller's home VAT currency cannot be issued in stella. Correct this invoice outside stella.",
} as const satisfies Record<InvoiceRemovalBlocker, string>;

const blocked = (reason: InvoiceRemovalBlocker): InvoiceRemoval => ({
  type: "blocked",
  reason,
  nextStep: NEXT_STEPS[reason],
});

const exists = async (query: PromiseLike<readonly unknown[]>) =>
  (await query).length > 0;

/**
 * Whether stella records that the client has the invoice: it was marked sent
 * or paid, an email send may have reached a recipient, or a payment on it
 * still stands. A send that every recipient refused is no delivery.
 */
const invoiceReachedClient = async (tx: Transaction, invoice: RemovalSubject) =>
  invoice.status === INVOICE_STATUS.SENT ||
  invoice.status === INVOICE_STATUS.PAID ||
  invoice.sentAt !== null ||
  (await exists(
    tx
      .select({ id: invoiceSends.id })
      .from(invoiceSends)
      .where(
        and(
          eq(invoiceSends.organizationId, invoice.organizationId),
          eq(invoiceSends.invoiceId, invoice.id),
          invoiceSendMayHaveReachedRecipient(),
        ),
      )
      .limit(1),
  )) ||
  (await hasActiveInvoicePayments(tx, invoice.id));

/**
 * Whether the invoice may be withdrawn as a non-VAT payer's document. Every
 * fact stella holds must say so: its own lines as they print (released lines
 * too: a void keeps what was issued) and its seller profile. Neither alone is
 * enough: the profile can change after issue, and a VAT payer can bill a line
 * as `not_vat_payer`. An invoice whose lines say nothing, or that names no
 * seller, counts as a VAT payer's, so an unknown status never loses a tax
 * document.
 */
const issuedAsNonVatPayer = async (
  tx: Transaction,
  invoice: RemovalSubject,
) => {
  if (invoice.sellerProfileId === null) {
    return false;
  }
  const seller = (
    await tx
      .select({ vatPayer: sellerProfiles.vatPayer })
      .from(sellerProfiles)
      .where(
        and(
          eq(sellerProfiles.id, invoice.sellerProfileId),
          eq(sellerProfiles.organizationId, invoice.organizationId),
        ),
      )
      .limit(1)
  ).at(0);
  if (seller === undefined || seller.vatPayer) {
    return false;
  }
  // An invoice holds at most the line limit, so an overflow is a broken invariant.
  const read = await readBounded(
    tx
      .select({ vatTreatment: invoiceLines.vatTreatment })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.organizationId, invoice.organizationId),
          eq(invoiceLines.invoiceId, invoice.id),
        ),
      )
      .orderBy(asc(invoiceLines.position), asc(invoiceLines.id)),
    LIMITS.invoiceLinesPerInvoice,
  );
  const lines =
    read.type === "overflow"
      ? panic("An invoice holds more lines than the line limit")
      : read.rows;
  return (
    issuerVatStatusOf(lines.map((line) => line.vatTreatment)) === "non_payer"
  );
};

/**
 * Whether the credit note a correction creates could be issued: it takes the
 * original's currency and seller, and states VAT when a credited line does.
 */
const correctionCreditNoteIssuable = async (
  tx: Transaction,
  invoice: RemovalSubject,
  creditedLines: readonly { vatAmount: number }[],
) => {
  const statesVat = creditedLines.some((line) => line.vatAmount !== 0);
  if (!statesVat || invoice.sellerProfileId === null) {
    return true;
  }
  const seller = (
    await tx
      .select({ country: sellerProfiles.country, vatId: sellerProfiles.vatId })
      .from(sellerProfiles)
      .where(
        and(
          eq(sellerProfiles.id, invoice.sellerProfileId),
          eq(sellerProfiles.organizationId, invoice.organizationId),
        ),
      )
      .limit(1)
  ).at(0);
  return seller === undefined
    ? true
    : creditNoteIssuable({
        country: seller.country,
        vatId: seller.vatId,
        currency: invoice.currency,
        statesVat,
      });
};

/** Credit notes naming this invoice: any one issued, else any draft. */
const creditNoteState = async (tx: Transaction, invoice: RemovalSubject) => {
  const naming = and(
    eq(invoices.organizationId, invoice.organizationId),
    eq(invoices.originalInvoiceId, invoice.id),
  );
  if (
    await exists(
      tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(naming, isNotNull(invoices.finalizedAt)))
        .limit(1),
    )
  ) {
    return "issued_credit_note" as const;
  }
  return (await exists(
    tx.select({ id: invoices.id }).from(invoices).where(naming).limit(1),
  ))
    ? ("draft_credit_note" as const)
    : null;
};

const removableNumber = async (
  tx: Transaction,
  invoice: RemovalSubject,
  type: ConfirmedInvoiceRemovalType,
): Promise<InvoiceRemoval> => ({
  type,
  invoiceNumber: invoice.invoiceNumber,
  numberRelease:
    invoice.invoiceNumber === null
      ? "manual"
      : await previewNumberRelease(tx, {
          organizationId: invoice.organizationId,
          invoiceId: invoice.id,
          documentType: invoice.documentType,
          invoiceNumber: invoice.invoiceNumber,
        }),
});

/** Lines a correction credits and copies: issued lines that still bill an amount. */
const correctableLines = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  invoiceId: SafeId<"invoice">,
) => {
  // An invoice holds at most the line limit, so an overflow is a broken invariant.
  const read = await readBounded(
    tx
      .select({
        id: invoiceLines.id,
        description: invoiceLines.description,
        recordedDescription: invoiceLines.recordedDescription,
        quantity: invoiceLines.quantity,
        unit: invoiceLines.unit,
        unitPrice: invoiceLines.unitPrice,
        netAmount: invoiceLines.netAmount,
        vatAmount: invoiceLines.vatAmount,
        vatRateBps: invoiceLines.vatRateBps,
        vatTreatment: invoiceLines.vatTreatment,
        exemptionReason: invoiceLines.exemptionReason,
        billingPurpose: invoiceLines.billingPurpose,
      })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.organizationId, organizationId),
          eq(invoiceLines.invoiceId, invoiceId),
          isNull(invoiceLines.releasedAt),
        ),
      )
      .orderBy(asc(invoiceLines.position), asc(invoiceLines.id)),
    LIMITS.invoiceLinesPerInvoice,
  );
  return read.type === "overflow"
    ? panic("An invoice holds more lines than the line limit")
    : read.rows;
};

type CorrectableLine = Awaited<ReturnType<typeof correctableLines>>[number];

/** The lines the correction's credit note credits: those that bill an amount. */
const creditedLines = (lines: readonly CorrectableLine[]) =>
  lines.filter((line) => line.netAmount > 0);

/** Why a VAT payer's delivered invoice cannot take the correction, if anything. */
const correctionBlocker = async (
  tx: Transaction,
  invoice: RemovalSubject,
): Promise<InvoiceRemovalBlocker | null> => {
  switch (invoice.status) {
    case INVOICE_STATUS.VOID:
      return "voided_tax_document";
    case INVOICE_STATUS.DRAFT:
      return "nothing_to_correct";
    case INVOICE_STATUS.FINALIZED:
    case INVOICE_STATUS.SENT:
    case INVOICE_STATUS.PAID:
      break;
    default:
      invoice.status satisfies never;
      return panic("Unknown invoice status");
  }
  if (invoice.workspaceId === null) {
    return "client_invoice";
  }
  if (
    await exists(
      tx
        .select({ id: invoiceAdvanceDeductions.id })
        .from(invoiceAdvanceDeductions)
        .where(
          and(
            eq(invoiceAdvanceDeductions.organizationId, invoice.organizationId),
            eq(invoiceAdvanceDeductions.invoiceId, invoice.id),
          ),
        )
        .limit(1),
    )
  ) {
    return "deducts_advances";
  }
  const lines = await correctableLines(tx, invoice.organizationId, invoice.id);
  if (lines.some((line) => line.netAmount < 0)) {
    return "negative_lines";
  }
  const credited = creditedLines(lines);
  if (credited.length === 0) {
    return "nothing_to_correct";
  }
  return (await correctionCreditNoteIssuable(tx, invoice, credited))
    ? null
    : "foreign_currency_credit_note";
};

/**
 * The one decision on whether and how an invoice can be taken back. Every
 * surface (the invoice detail, delete, correct; so the web app, MCP and the
 * CLI) reads it here and nowhere else.
 *
 * Never issued: delete. Issued with no delivery recorded in stella: delete
 * with a reason; the number is released. Delivered: an invoice issued as a
 * non-VAT payer's document may still be deleted with a reason once its
 * payments are voided; a VAT payer's delivered tax document changes only
 * through a corrective document (CZ § 45 ZDPH, EU VAT Directive art. 219),
 * so it can only be corrected.
 */
export const readInvoiceRemoval = async (
  tx: Transaction,
  invoice: RemovalSubject,
): Promise<InvoiceRemoval> => {
  // An invoice issued before issue dates were recorded has no finalizedAt;
  // its status still says it was issued.
  if (invoice.status === INVOICE_STATUS.DRAFT && invoice.finalizedAt === null) {
    return { type: "deletable-draft" };
  }
  if (invoice.documentType === "credit_note") {
    return blocked("credit_note_document");
  }
  const credit = await creditNoteState(tx, invoice);
  if (credit !== null) {
    return blocked(credit);
  }
  if (
    await exists(
      tx
        .select({ id: invoiceAdvanceDeductions.id })
        .from(invoiceAdvanceDeductions)
        .where(
          and(
            eq(invoiceAdvanceDeductions.organizationId, invoice.organizationId),
            eq(invoiceAdvanceDeductions.advanceInvoiceId, invoice.id),
          ),
        )
        .limit(1),
    )
  ) {
    return blocked("advance_deducted");
  }
  if (!(await invoiceReachedClient(tx, invoice))) {
    return await removableNumber(tx, invoice, "deletable-unsent");
  }
  if (await issuedAsNonVatPayer(tx, invoice)) {
    return (await hasActiveInvoicePayments(tx, invoice.id))
      ? blocked("active_payments")
      : await removableNumber(tx, invoice, "deletable-sent-non-vat");
  }
  const blocker = await correctionBlocker(tx, invoice);
  return blocker === null ? { type: "correct-only" } : blocked(blocker);
};

const ALL_STATUSES = [...INVOICE_STATUSES];

const removalRefusal = (removal: InvoiceRemoval): HandlerError | null => {
  switch (removal.type) {
    case "deletable-draft":
    case "deletable-unsent":
    case "deletable-sent-non-vat":
      return null;
    case "correct-only":
      return new HandlerError({
        status: 409,
        code: "invoice_correction_required",
        message:
          "A VAT payer's invoice that reached the client cannot be deleted; only a corrective document can change it",
        hint: "Correct it with invoices.corrections.create: it creates a credit note for this invoice and a new draft linked to it.",
      });
    case "blocked":
      return new HandlerError({
        status: 409,
        code: "invoice_removal_blocked",
        message: `This invoice cannot be deleted or corrected (${removal.reason})`,
        hint: removal.nextStep,
      });
    default:
      removal satisfies never;
      return panic("Unknown invoice removal");
  }
};

type InvoiceDeleteRequest = {
  /** Why an issued invoice is deleted; required unless it was never issued. */
  reason?: string | undefined;
  /** The removal the caller confirmed; must match the current one. */
  confirm?: ConfirmedInvoiceRemovalType | undefined;
};

type DeleteInvoiceOptions = {
  actorUserId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  invoiceId: SafeId<"invoice">;
  request: InvoiceDeleteRequest;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

export type DeletedInvoice = {
  deleted: true;
  removal: InvoiceRemoval["type"];
  numberRelease: InvoiceNumberRelease | null;
};

/**
 * Deletes an invoice as `readInvoiceRemoval` allows, in one transaction: its
 * lines, sends and voided payments go with it, its time entries and
 * expenses return to approved and unbilled, and an issued number is
 * released (`releaseInvoiceNumber`).
 */
export const deleteInvoiceAsAllowed = async (
  tx: Transaction,
  {
    actorUserId,
    organizationId,
    workspaceId,
    invoiceId,
    request,
    now,
    recordAuditEvent,
  }: DeleteInvoiceOptions,
): Promise<Result<DeletedInvoice, HandlerError>> => {
  const running = await guardRunningTimeEntries({
    tx,
    organizationId,
    workspaceId,
    actorUserId,
    selection: { type: "invoice", invoiceId },
  });
  if (running.isErr()) {
    return Result.err(running.error);
  }
  const invoice = await lockInvoiceInStatus(tx, {
    invoiceId,
    workspaceId,
    status: ALL_STATUSES,
    matterLocks: running.value,
  });
  if (!invoice) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Invoice not found",
        hint: "List the matter's invoices with invoices.list and pass one of their ids.",
      }),
    );
  }
  const removal = await readInvoiceRemoval(tx, { ...invoice, organizationId });
  const refusal = removalRefusal(removal);
  if (refusal !== null) {
    return Result.err(refusal);
  }
  const reason = request.reason?.trim() ?? "";
  if (removal.type !== "deletable-draft") {
    if (request.confirm !== removal.type) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_removal_changed",
          message: `Deleting this invoice needs confirm: "${removal.type}"`,
          hint:
            removal.type === "deletable-sent-non-vat"
              ? "The client already received this invoice. Read it with invoices.get, confirm with the user, then pass confirm and a reason."
              : "Read it with invoices.get, confirm with the user, then pass confirm and a reason.",
        }),
      );
    }
    if (reason.length === 0) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: "invoice_removal_reason_required",
          message: "Deleting an issued invoice needs a reason",
          hint: "Pass reason: why the invoice is withdrawn; it is kept in the audit log.",
        }),
      );
    }
  }

  // The guard's locks are retained; each release audits what it restores.
  await releaseInvoiceTimeEntries(tx, {
    matterLocks: running.value,
    entries: { type: "invoice" },
    now,
    recordAuditEvent,
  });
  await releaseInvoiceExpenses(tx, {
    invoiceId,
    selection: { type: "invoice" },
    now,
    recordAuditEvent,
  });
  const released =
    removal.type === "deletable-draft" || invoice.invoiceNumber === null
      ? null
      : await releaseInvoiceNumber(
          tx,
          {
            organizationId,
            invoiceId,
            documentType: invoice.documentType,
            invoiceNumber: invoice.invoiceNumber,
          },
          recordAuditEvent,
        );
  await tx
    .delete(invoices)
    .where(
      and(eq(invoices.id, invoiceId), invoiceInMatter(invoices, workspaceId)),
    );
  await recordBillingCapCrossings(tx, { workspaceId, recordAuditEvent });

  await recordAuditEvent(tx, [
    {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
      resourceId: invoiceId,
      metadata: {
        removal: removal.type,
        ...(reason.length > 0 ? { reason } : {}),
        ...(released === null ? {} : { numberRelease: released }),
      },
      changes: {
        deleted: {
          old: {
            invoiceNumber: invoice.invoiceNumber,
            documentType: invoice.documentType,
            status: invoice.status,
            currency: invoice.currency,
            totalAmount: invoice.totalAmount,
            vatAmount: invoice.vatAmount,
            finalizedAt: invoice.finalizedAt?.toISOString() ?? null,
            sentAt: invoice.sentAt?.toISOString() ?? null,
          },
          new: null,
        },
      },
    },
  ]);
  return Result.ok({
    deleted: true,
    removal: removal.type,
    numberRelease: released?.type ?? null,
  });
};

type CorrectInvoiceOptions = {
  actorUserId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  invoiceId: SafeId<"invoice">;
  /** The issue date of the credit note, the caller's local today. */
  creditNoteDate: string;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

export type CorrectedInvoice = {
  creditNoteId: SafeId<"invoice">;
  replacementInvoiceId: SafeId<"invoice">;
};

/** A copy of an issued line for the replacement draft, free to edit. */
const replacementLineDraft = (line: CorrectableLine): InvoiceLineDraft => ({
  description: line.description,
  ...(line.recordedDescription === null
    ? {}
    : { recordedDescription: line.recordedDescription }),
  quantity: line.quantity,
  unit: line.unit,
  unitPrice: line.unitPrice,
  netAmount: line.netAmount,
  vatRateBps: line.vatRateBps,
  vatTreatment: line.vatTreatment,
  exemptionReason: line.exemptionReason,
  source: INVOICE_LINE_SOURCE.MANUAL,
  billingPurpose:
    line.billingPurpose === INVOICE_BILLING_PURPOSE.FLAT_FEE
      ? INVOICE_BILLING_PURPOSE.FLAT_FEE
      : INVOICE_BILLING_PURPOSE.ORDINARY,
  timeEntryId: null,
  expenseId: null,
  creditedLineId: null,
});

/**
 * The replacement a correction already made for this invoice. A correction
 * is two documents; when only its draft credit note was deleted, a retry
 * credits the invoice again and keeps this replacement. `createReplacement`
 * is the only writer of `correctsInvoiceId` and runs only when this finds
 * none under the original's lock, so an invoice never has two.
 */
const existingReplacement = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  invoiceId: SafeId<"invoice">,
) =>
  (
    await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.organizationId, organizationId),
          eq(invoices.correctsInvoiceId, invoiceId),
        ),
      )
      .limit(1)
  ).at(0)?.id ?? null;

type CreateReplacementOptions = {
  organizationId: SafeId<"organization">;
  matterId: SafeId<"workspace">;
  invoice: NonNullable<Awaited<ReturnType<typeof lockInvoiceInStatus>>>;
  lines: readonly CorrectableLine[];
  creditNoteId: SafeId<"invoice">;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/** A draft with the original's buyer, dates and lines, linked to it. */
const createReplacement = async (
  tx: Transaction,
  {
    organizationId,
    matterId,
    invoice,
    lines,
    creditNoteId,
    now,
    recordAuditEvent,
  }: CreateReplacementOptions,
): Promise<Result<SafeId<"invoice">, HandlerError>> => {
  if ((await matterInvoiceCount(tx, matterId)) >= LIMITS.invoicesPerWorkspace) {
    return Result.err(matterInvoiceLimitRefusal());
  }
  const original = await tx.query.invoices.findFirst({
    where: { id: { eq: invoice.id }, organizationId: { eq: organizationId } },
    columns: {
      clientId: true,
      billingMode: true,
      flatFeeAmount: true,
      reference: true,
      notes: true,
      buyerName: true,
      buyerRegistrationId: true,
      buyerTaxId: true,
      buyerVatId: true,
      buyerAddressLine1: true,
      buyerAddressLine2: true,
      buyerCity: true,
      buyerPostalCode: true,
      buyerCountry: true,
    },
  });
  if (!original) {
    return panic("The locked invoice disappeared before its correction");
  }
  const [replacement] = await tx
    .insert(invoices)
    .values({
      ...original,
      organizationId,
      workspaceId: matterId,
      documentType: invoice.documentType,
      correctsInvoiceId: invoice.id,
      invoiceNumber: null,
      invoiceDate: invoice.invoiceDate,
      taxableSupplyDate: invoice.taxableSupplyDate,
      dueDate: invoice.dueDate,
      currency: invoice.currency,
      language: invoice.language,
      sellerProfileId: invoice.sellerProfileId,
      status: INVOICE_STATUS.DRAFT,
    })
    .returning({ id: invoices.id });
  if (!replacement) {
    return panic("Invoice insert returned no row");
  }
  const scope = { invoiceId: replacement.id, workspaceId: matterId };
  const inserted = await insertInvoiceLines(
    tx,
    { ...scope, organizationId },
    lines.map(replacementLineDraft),
    { recordAuditEvent },
  );
  if (inserted.isErr()) {
    return Result.err(inserted.error);
  }
  const totals = await recalculateInvoiceTotals(
    tx,
    scope,
    now,
    recordAuditEvent,
  );
  if (totals.isErr()) {
    return Result.err(totals.error);
  }
  await recordAuditEvent(tx, [
    {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
      resourceId: replacement.id,
      metadata: {
        documentType: invoice.documentType,
        correctsInvoiceId: invoice.id,
        creditNoteId,
      },
      changes: {
        created: {
          old: null,
          new: {
            invoiceNumber: null,
            invoiceDate: invoice.invoiceDate,
            currency: invoice.currency,
            status: INVOICE_STATUS.DRAFT,
          },
        },
      },
    },
  ]);
  return Result.ok(replacement.id);
};

/**
 * Corrects a VAT payer's delivered invoice the only lawful way: a draft
 * credit note that credits every line's amount (the work stays billed, on
 * the original) and a draft replacement with the original's buyer, dates and
 * lines, linked to it, for the user to fix and issue.
 */
export const correctInvoiceAsAllowed = async (
  tx: Transaction,
  {
    actorUserId,
    memberRole,
    organizationId,
    workspaceId,
    invoiceId,
    creditNoteDate,
    now,
    recordAuditEvent,
  }: CorrectInvoiceOptions,
): Promise<Result<CorrectedInvoice, HandlerError>> => {
  // The credit note's own creation takes these locks in this order too.
  const running = await guardRunningTimeEntries({
    tx,
    organizationId,
    workspaceId,
    actorUserId,
    selection: {
      type: "invoice",
      invoiceId,
      runningCheck: "additional",
      additionalIds: [],
    },
  });
  if (running.isErr()) {
    return Result.err(running.error);
  }
  const invoice = await lockInvoiceInStatus(tx, {
    invoiceId,
    workspaceId,
    status: ALL_STATUSES,
    matterLocks: running.value,
  });
  if (!invoice) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Invoice not found",
        hint: "List the matter's invoices with invoices.list and pass one of their ids.",
      }),
    );
  }
  const removal = await readInvoiceRemoval(tx, { ...invoice, organizationId });
  switch (removal.type) {
    case "correct-only":
      break;
    case "deletable-draft":
    case "deletable-unsent":
    case "deletable-sent-non-vat":
      return Result.err(
        new HandlerError({
          status: 409,
          code: "invoice_removal_changed",
          message:
            "Only a VAT payer's invoice that reached the client is corrected this way",
          hint: "Delete it instead with invoices.delete; read invoices.get for what it allows.",
        }),
      );
    case "blocked":
      return Result.err(
        removalRefusal(removal) ?? panic("A blocked removal has a refusal"),
      );
    default:
      removal satisfies never;
      return panic("Unknown invoice removal");
  }
  const matterId =
    invoice.workspaceId ?? panic("A correctable invoice bills one matter");
  const lines = await correctableLines(tx, organizationId, invoiceId);
  const creditNote = await createDraftInvoice(tx, {
    actorUserId,
    memberRole,
    organizationId,
    workspaceId: matterId,
    body: createInvoiceInput({
      documentType: "credit_note",
      originalInvoiceId: invoiceId,
      invoiceDate: creditNoteDate,
      // The correction is made on the day its credit note is issued.
      taxableSupplyDate: creditNoteDate,
      currency: invoice.currency,
      language: invoice.language,
      timeEntryIds: [],
      creditLines: creditedLines(lines).map((line) => ({
        type: "amount" as const,
        lineId: line.id,
        netAmountMinor: line.netAmount,
      })),
    }),
    now,
    recordAuditEvent,
  });
  if (creditNote.isErr()) {
    return Result.err(creditNote.error);
  }
  // Under the original's lock, so two corrections cannot both create one.
  const kept = await existingReplacement(tx, organizationId, invoiceId);
  const replacement: Result<SafeId<"invoice">, HandlerError> = kept === null
    ? await createReplacement(tx, {
        organizationId,
        matterId,
        invoice,
        lines,
        creditNoteId: creditNote.value.id,
        now,
        recordAuditEvent,
      })
    : Result.ok(kept);
  if (replacement.isErr()) {
    return Result.err(replacement.error);
  }
  const corrected = {
    creditNoteId: creditNote.value.id,
    replacementInvoiceId: replacement.value,
  };
  await recordAuditEvent(tx, [
    {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
      resourceId: invoiceId,
      changes: { correctedBy: { old: null, new: corrected } },
    },
  ]);
  return Result.ok(corrected);
};
