import { panic, Result } from "better-result";
import { and, asc, eq, isNotNull, isNull, ne } from "drizzle-orm";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import type {
  ConfirmedInvoiceRemovalType,
  InvoiceNumberRelease,
  InvoiceRemoval,
  InvoiceRemovalBlocker,
} from "@stll/api-contract";
import { issuedVatStatusOf, type IssuerVatStatus } from "@stll/invoicing";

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
  LIVE_REPLACEMENT_STEP,
  readCreditedInvoiceWork,
  readLiveReplacement,
  readReplacedEntryIds,
  releaseReplacedWork,
} from "@/api/lib/billing/invoice-credit-release";
import {
  insertInvoiceLines,
  type InvoiceLineDraft,
  matterInvoiceCount,
  matterInvoiceLimitRefusal,
  recalculateInvoiceTotals,
} from "@/api/lib/billing/invoice-lines";
import {
  paymentInstructionPaused,
  paymentInstructionWritesEnabled,
} from "@/api/lib/billing/invoice-payment-instruction";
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
  | "issuedSellerVatPayer"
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
  voided_replacement:
    "The invoice that replaced this one was voided, so it cannot be corrected this way again. Issue a credit note with invoices.create that credits whole lines (type full), which makes their work billable again, then bill a new invoice.",
  credit_note_keeps_work:
    "The invoice that replaced this one was voided, but its credit note leaves the time entries and expenses billed here. Void every credit note that credits an amount (not whole lines) with invoices.transition (a step in your accounts, not an edit), after voiding any refund recorded on it, and issue one with invoices.create that credits whole lines (type full); that makes the work billable again. A client who has the voided credit note must be told that the new one takes its place.",
  credited_work_kept:
    "A credit note that can no longer be voided credits some of this invoice's time entries or expenses by their whole amount. The client owes nothing for them, but they stay billed on this invoice. If that work is still to be billed, write it by hand as a line of a new invoice.",
  live_replacement: LIVE_REPLACEMENT_STEP,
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

/**
 * Steps for an `issued_credit_note` whose work is not where the general one
 * expects it: still billed here with no replacement, or beside a voided
 * document. Voiding a credit note is an accounting step, so without a voided
 * replacement it is named only for one the client does not have.
 */
const CREDIT_NOTE_STEPS = {
  handwritten_note_keeps_work:
    "The invoice that replaced this one was voided, but credit notes with lines written by hand use up the amount while the time entries and expenses stay billed here. Void every such credit note with invoices.transition (a step in your accounts, not an edit), after voiding any refund recorded on it, and issue one with invoices.create that credits whole lines (type full); that makes the work billable again. A client who has the voided credit note must be told that the new one takes its place.",
  unsent_note_keeps_work:
    "A credit note credits this invoice, but its time entries and expenses stay billed here. If the client does not have that credit note, void it with invoices.transition (a step in your accounts, not an edit) and issue one with invoices.create that credits whole lines (type full); that makes the work billable again.",
  notes_keep_work:
    "Issued credit notes credit this invoice, so it stays on record. Its time entries and expenses stay billed on it.",
  voided_note_on_live_invoice:
    "A voided credit note still names this invoice, so it cannot be deleted. Void this invoice with invoices.transition instead, after voiding its payments; its time entries and expenses return to unbilled.",
  voided_note_on_voided_invoice:
    "A voided credit note still names this voided invoice, so both stay on record; nothing more is needed.",
} as const;

const blocked = (
  reason: InvoiceRemovalBlocker,
  nextStep: string = NEXT_STEPS[reason],
): InvoiceRemoval => ({ type: "blocked", reason, nextStep });

const exists = async (query: PromiseLike<readonly unknown[]>) =>
  (await query).length > 0;

/**
 * Whether stella records that the client has the invoice: it was marked sent
 * or paid, an email send may have reached a recipient, or a payment on it
 * still stands. A send that every recipient refused is no delivery.
 */
const invoiceReachedClient = async (
  tx: Transaction,
  invoice: Pick<RemovalSubject, "id" | "status" | "sentAt" | "organizationId">,
) =>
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
 * The seller VAT status the invoice was issued under: the status recorded
 * over its issues, confirmed by its own lines as they print (released lines
 * too: a void keeps what was issued). The current seller profile never
 * decides: it can change after issue. An invoice issued before the status was
 * recorded counts as unknown, so it is never withdrawn as a non-payer's.
 */
const issuedVatStatus = async (
  tx: Transaction,
  invoice: RemovalSubject,
): Promise<IssuerVatStatus> => {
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
  return issuedVatStatusOf({
    sellerVatPayerAtIssue: invoice.issuedSellerVatPayer,
    treatments: lines.map((line) => line.vatTreatment),
  });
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

/**
 * The replacement a correction already made for this invoice. A correction
 * is two documents; when only its credit note was deleted or voided, a retry
 * credits the invoice again and keeps this replacement. `createReplacement`
 * is the only writer of `correctsInvoiceId` and runs only when this finds
 * none under the original's lock, so an invoice never has two. A voided one
 * is never reused, so `readInvoiceRemoval` refuses the retry.
 */
const readReplacement = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  invoiceId: SafeId<"invoice">,
) =>
  (
    await tx
      .select({ id: invoices.id, status: invoices.status })
      .from(invoices)
      .where(
        and(
          eq(invoices.organizationId, organizationId),
          eq(invoices.correctsInvoiceId, invoiceId),
        ),
      )
      .limit(1)
  ).at(0) ?? null;

/**
 * Credit notes naming this invoice: the ones issued and not voided, else any
 * draft, else any voided. A voided one credits nothing, so the invoice may be
 * corrected again, but it still names the invoice, which cannot be deleted.
 */
const readCreditNoteState = async (
  tx: Transaction,
  invoice: RemovalSubject,
) => {
  const naming = and(
    eq(invoices.organizationId, invoice.organizationId),
    eq(invoices.originalInvoiceId, invoice.id),
  );
  const issued = await readBounded(
    tx
      .select({
        id: invoices.id,
        status: invoices.status,
        sentAt: invoices.sentAt,
      })
      .from(invoices)
      .where(
        and(
          naming,
          ne(invoices.status, INVOICE_STATUS.VOID),
          isNotNull(invoices.finalizedAt),
        ),
      ),
    1,
  );
  if (issued.type === "overflow") {
    return { type: "issued" as const, onlyNote: null };
  }
  const [onlyNote] = issued.rows;
  if (onlyNote !== undefined) {
    return { type: "issued" as const, onlyNote };
  }
  const [other] = await tx
    .select({ status: invoices.status })
    .from(invoices)
    .where(naming)
    // Drafts first: false sorts before true.
    .orderBy(eq(invoices.status, INVOICE_STATUS.VOID))
    .limit(1);
  if (other === undefined) {
    return { type: "none" as const };
  }
  return other.status === INVOICE_STATUS.VOID
    ? { type: "voided" as const }
    : { type: "draft" as const };
};

/** An invoice that issued credit notes credit stays; this says what to do. */
const issuedCreditBlock = async (
  tx: Transaction,
  invoice: RemovalSubject,
  /** The issued credit note when there is just one, null when several. */
  onlyNote: Pick<RemovalSubject, "id" | "status" | "sentAt"> | null,
): Promise<InvoiceRemoval> => {
  const replacement = await readReplacement(
    tx,
    invoice.organizationId,
    invoice.id,
  );
  if (replacement !== null && replacement.status !== INVOICE_STATUS.VOID) {
    return blocked("issued_credit_note");
  }
  const { creditedInFull, voidableInPart, uncredited } =
    await readCreditedInvoiceWork(tx, invoice.id);
  // Without a voided replacement, uncredited work is rightly billed here.
  if (replacement !== null && creditedInFull !== "voidable") {
    switch (uncredited) {
      case "creditable":
        return blocked("voided_replacement");
      case "handwritten_credit":
        return blocked(
          "credit_note_keeps_work",
          CREDIT_NOTE_STEPS.handwritten_note_keeps_work,
        );
      case "kept":
        return blocked("credited_work_kept");
      case "none":
        break;
      default:
        uncredited satisfies never;
        return panic("Unknown uncredited work");
    }
    if (voidableInPart) {
      return blocked("credit_note_keeps_work");
    }
  }
  switch (creditedInFull) {
    case "none":
      return blocked("issued_credit_note");
    case "final":
      return blocked("credited_work_kept");
    case "voidable":
      break;
    default:
      creditedInFull satisfies never;
      return panic("Unknown credited work");
  }
  if (replacement !== null) {
    return blocked("credit_note_keeps_work");
  }
  return blocked(
    "issued_credit_note",
    onlyNote === null ||
      (await invoiceReachedClient(tx, {
        ...onlyNote,
        organizationId: invoice.organizationId,
      }))
      ? CREDIT_NOTE_STEPS.notes_keep_work
      : CREDIT_NOTE_STEPS.unsent_note_keeps_work,
  );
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
          sellerProfileId: invoice.sellerProfileId,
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

/** An invoice only a voided credit note still names cannot be deleted. */
const voidedCreditNote = (invoice: RemovalSubject) =>
  blocked(
    "issued_credit_note",
    invoice.status === INVOICE_STATUS.VOID
      ? CREDIT_NOTE_STEPS.voided_note_on_voided_invoice
      : CREDIT_NOTE_STEPS.voided_note_on_live_invoice,
  );

/**
 * An issued invoice that may be deleted, unless another record holds it: a
 * live replacement, which charges for the work a deletion would release, or
 * a voided credit note that still names it.
 */
const deletableUnlessHeld = async (
  tx: Transaction,
  invoice: RemovalSubject,
  type: ConfirmedInvoiceRemovalType,
  credit: "none" | "voided",
): Promise<InvoiceRemoval> => {
  const replacement = await readLiveReplacement(tx, invoice.id);
  if (replacement !== null) {
    return blocked(
      "live_replacement",
      `Invoice ${replacement} replaces this one. ${LIVE_REPLACEMENT_STEP}`,
    );
  }
  return credit === "voided"
    ? voidedCreditNote(invoice)
    : await removableNumber(tx, invoice, type);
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
  const credit = await readCreditNoteState(tx, invoice);
  switch (credit.type) {
    case "none":
    case "voided":
      break;
    case "draft":
      return blocked("draft_credit_note");
    case "issued":
      return await issuedCreditBlock(tx, invoice, credit.onlyNote);
    default:
      credit satisfies never;
      return panic("Unknown credit note state");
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
    return await deletableUnlessHeld(
      tx,
      invoice,
      "deletable-unsent",
      credit.type,
    );
  }
  const vatStatus = await issuedVatStatus(tx, invoice);
  switch (vatStatus) {
    case "non_payer":
      return credit.type === "none" &&
        (await hasActiveInvoicePayments(tx, invoice.id))
        ? blocked("active_payments")
        : await deletableUnlessHeld(
            tx,
            invoice,
            "deletable-sent-non-vat",
            credit.type,
          );
    case "vat_payer":
    case "unknown": {
      const blocker = await correctionBlocker(tx, invoice);
      if (blocker !== null) {
        return blocked(blocker);
      }
      const replacement = await readReplacement(
        tx,
        invoice.organizationId,
        invoice.id,
      );
      return replacement?.status === INVOICE_STATUS.VOID
        ? blocked("voided_replacement")
        : { type: "correct-only" };
    }
    default: {
      vatStatus satisfies never;
      return panic("Unhandled issued VAT status");
    }
  }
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
 * released (`releaseInvoiceNumber`). Deleting a replacement also frees the
 * credited work of the invoice it corrects (`releaseReplacedWork`).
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
  const replacedEntryIds = await readReplacedEntryIds(tx, invoiceId);
  const running = await guardRunningTimeEntries({
    tx,
    organizationId,
    workspaceId,
    actorUserId,
    selection: { type: "invoice", invoiceId, additionalIds: replacedEntryIds },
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
    recordAuditEvent,
  });
  await releaseInvoiceExpenses(tx, {
    invoiceId,
    selection: { type: "invoice" },
    recordAuditEvent,
  });
  const replaced = await releaseReplacedWork(tx, {
    replacement: invoice,
    workspaceId,
    matterLocks: running.value,
    lockedTimeEntryIds: new Set(replacedEntryIds),
    now,
    recordAuditEvent,
  });
  if (replaced.isErr()) {
    return Result.err(replaced.error);
  }
  const released =
    removal.type === "deletable-draft" || invoice.invoiceNumber === null
      ? null
      : await releaseInvoiceNumber(
          tx,
          {
            organizationId,
            invoiceId,
            documentType: invoice.documentType,
            sellerProfileId: invoice.sellerProfileId,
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
  credit: null,
});

type CreateReplacementOptions = {
  organizationId: SafeId<"organization">;
  matterId: SafeId<"workspace">;
  invoice: NonNullable<Awaited<ReturnType<typeof lockInvoiceInStatus>>>;
  lines: readonly CorrectableLine[];
  creditNoteId: SafeId<"invoice">;
  recordAuditEvent: AuditRecorder;
};

// Only the copy projection may flow from an issued row into the new draft.
// Reset fields are supplied by the correction, omitted fields use insert defaults.
const REPLACEMENT_FIELDS = {
  id: "omit",
  externalChangeKey: "omit",
  externalId: "omit",
  externalSource: "omit",
  importedAt: "omit",
  organizationId: "reset",
  clientId: "copy",
  workspaceId: "reset",
  invoiceNumber: "reset",
  documentType: "copy",
  originalInvoiceId: "omit",
  correctsInvoiceId: "reset",
  billingMode: "copy",
  flatFeeAmount: "copy",
  finalizedAt: "omit",
  reference: "copy",
  status: "reset",
  invoiceDate: "copy",
  taxableSupplyDate: "copy",
  dueDate: "copy",
  currency: "copy",
  language: "copy",
  sellerProfileId: "copy",
  settlementAccountId: "copy",
  settlementScheme: "omit",
  settlementIban: "omit",
  settlementBic: "omit",
  settlementAccountNumber: "omit",
  settlementSortCode: "omit",
  settlementRoutingNumber: "omit",
  settlementAccountType: "omit",
  settlementBankName: "omit",
  settlementSnapshottedAt: "omit",
  issuedSellerVatPayer: "omit",
  paymentInstruction: "copy",
  numberDuplicate: "omit",
  buyerName: "copy",
  buyerRegistrationId: "copy",
  buyerTaxId: "copy",
  buyerVatId: "copy",
  buyerAddressLine1: "copy",
  buyerAddressLine2: "copy",
  buyerCity: "copy",
  buyerPostalCode: "copy",
  buyerCountry: "copy",
  netAmount: "omit",
  vatAmount: "omit",
  vatExchangeRate: "omit",
  vatExchangeRateSource: "omit",
  vatExchangeRateDate: "omit",
  vatExchangeRateReference: "omit",
  vatExchangeRateTaxPoint: "omit",
  totalAmount: "omit",
  notes: "copy",
  sentAt: "omit",
  paidAt: "omit",
  createdAt: "omit",
  updatedAt: "omit",
} as const satisfies Record<
  keyof typeof invoices.$inferInsert,
  "copy" | "reset" | "omit"
>;

type ReplacementFields = typeof REPLACEMENT_FIELDS;
type ReplacementKeys<Action extends "copy" | "reset"> = {
  [K in keyof ReplacementFields]: ReplacementFields[K] extends Action
    ? K
    : never;
}[keyof ReplacementFields];

/** A draft with the original's buyer, dates and lines, linked to it. */
const createReplacement = async (
  tx: Transaction,
  {
    organizationId,
    matterId,
    invoice,
    lines,
    creditNoteId,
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
      paymentInstruction: true,
      settlementAccountId: true,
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
      documentType: true,
      invoiceDate: true,
      taxableSupplyDate: true,
      dueDate: true,
      currency: true,
      language: true,
      sellerProfileId: true,
    } satisfies Record<ReplacementKeys<"copy">, true>,
  });
  if (!original) {
    return panic("The locked invoice disappeared before its correction");
  }
  if (
    original.paymentInstruction !== null &&
    !paymentInstructionWritesEnabled()
  ) {
    return Result.err(paymentInstructionPaused());
  }
  const reset = {
    organizationId,
    workspaceId: matterId,
    correctsInvoiceId: invoice.id,
    invoiceNumber: null,
    status: INVOICE_STATUS.DRAFT,
  } satisfies Required<
    Pick<typeof invoices.$inferInsert, ReplacementKeys<"reset">>
  >;
  const [replacement] = await tx
    .insert(invoices)
    .values({ ...original, ...reset })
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
  const totals = await recalculateInvoiceTotals(tx, scope, recordAuditEvent);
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
    recordAuditEvent,
  });
  if (creditNote.isErr()) {
    return Result.err(creditNote.error);
  }
  // Under the original's lock, so two corrections cannot both create one.
  const kept = await readReplacement(tx, organizationId, invoiceId);
  const replacement: Result<SafeId<"invoice">, HandlerError> = kept === null
    ? await createReplacement(tx, {
        organizationId,
        matterId,
        invoice,
        lines,
        creditNoteId: creditNote.value.id,
        recordAuditEvent,
      })
    : Result.ok(kept.id);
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
