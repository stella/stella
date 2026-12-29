import { panic, Result } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import {
  INVOICE_LINE_SOURCE,
  type InvoiceWorkOnRemoval,
} from "@stll/api-contract";

import {
  INVOICE_ATTACHMENT,
  INVOICE_BILLING_PURPOSE,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  timeEntries,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { recordBillingCapCrossingsForMatters } from "@/api/lib/billing/arrangements";
import { buyerSnapshotOf } from "@/api/lib/billing/invoice-prefill.logic";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type AcquiredInvoiceMatterLocks,
  lockInvoiceCreditNotes,
  lockOriginalInvoice,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  releaseInvoiceExpenses,
  releaseInvoiceTimeEntries,
} from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const originalLine = alias(invoiceLines, "credited_original_line");

const BILLED_LINE_COLUMNS = {
  id: originalLine.id,
  invoiceId: originalLine.invoiceId,
  workspaceId: originalLine.workspaceId,
  timeEntryId: originalLine.timeEntryId,
  expenseId: originalLine.expenseId,
  billingPurpose: originalLine.billingPurpose,
};

type BilledLine = Pick<
  typeof invoiceLines.$inferSelect,
  keyof typeof BILLED_LINE_COLUMNS
>;

type CreditedWork = {
  lines: {
    id: SafeId<"invoiceLine">;
    workspaceId: SafeId<"workspace">;
  }[];
  timeEntryIds: SafeId<"timeEntry">[];
  expenseIds: SafeId<"expense">[];
};

/**
 * What these original lines bill: the time entry or expense of each, and for
 * a flat-fee line the entries the fee covers.
 */
const workBilledBy = async (
  tx: Transaction,
  lines: readonly BilledLine[],
): Promise<CreditedWork> => {
  const flatFeeInvoices = [
    ...new Set(
      lines
        .filter(
          (line) => line.billingPurpose === INVOICE_BILLING_PURPOSE.FLAT_FEE,
        )
        .map((line) => line.invoiceId),
    ),
  ];
  const coveredRead =
    flatFeeInvoices.length === 0
      ? { type: "complete" as const, rows: [] }
      : await readBounded(
          tx
            .select({ id: timeEntries.id })
            .from(timeEntries)
            .where(
              and(
                inArray(timeEntries.invoiceId, flatFeeInvoices),
                eq(timeEntries.invoiceAttachment, INVOICE_ATTACHMENT.COVERED),
              ),
            ),
          LIMITS.timeEntriesPerWorkspace,
        );
  if (coveredRead.type === "overflow") {
    return panic("A flat fee covers more entries than a matter holds");
  }
  const covered = coveredRead.rows;
  return {
    lines: lines.map((line) => ({
      id: line.id,
      workspaceId: line.workspaceId,
    })),
    timeEntryIds: [
      ...lines.flatMap((line) =>
        line.timeEntryId === null ? [] : [line.timeEntryId],
      ),
      ...covered.map((entry) => entry.id),
    ],
    expenseIds: lines.flatMap((line) =>
      line.expenseId === null ? [] : [line.expenseId],
    ),
  };
};

/** A credit-note line credits its original line in full or by an amount. */
const creditsOriginalLine = or(
  eq(originalLine.id, invoiceLines.creditedLineId),
  eq(originalLine.id, invoiceLines.amountCreditedLineId),
);

/** The work behind the original lines a credit note's lines are joined to. */
const readNoteWork = async (
  tx: Transaction,
  creditNoteId: SafeId<"invoice">,
  credits: SQL | undefined,
): Promise<CreditedWork> => {
  // A credit note holds at most the line limit, so an overflow is a broken invariant.
  const linesRead = await readBounded(
    tx
      .select(BILLED_LINE_COLUMNS)
      .from(invoiceLines)
      .innerJoin(originalLine, credits)
      .where(eq(invoiceLines.invoiceId, creditNoteId)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (linesRead.type === "overflow") {
    return panic("A credit note holds more lines than an invoice may");
  }
  return await workBilledBy(tx, linesRead.rows);
};

/**
 * The entries issuing a credit note may release, for the caller to lock before
 * any invoice row. An amount line counts too: removing the replacement in the
 * meantime can turn it into a full credit.
 */
export const readCreditNoteEntryIds = async (
  tx: Transaction,
  creditNoteId: SafeId<"invoice">,
): Promise<SafeId<"timeEntry">[]> =>
  (
    await readNoteWork(
      tx,
      creditNoteId,
      and(creditsOriginalLine, isNull(originalLine.releasedAt)),
    )
  ).timeEntryIds;

/** The credited work no longer matches what the caller locked or read. */
const creditedWorkChanged = () =>
  new HandlerError({
    status: 409,
    code: "time_entry_selection_changed",
    message: "The credited work changed in the meantime",
    hint: "Reload the invoice and try again.",
  });

type ReleaseWorkScope = {
  matterLocks: AcquiredInvoiceMatterLocks;
  /** The entries the running guard locked for this change. */
  lockedTimeEntryIds: ReadonlySet<SafeId<"timeEntry">>;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

type ReleaseBilledWorkOptions = ReleaseWorkScope & {
  originalInvoiceId: SafeId<"invoice">;
  work: CreditedWork;
  metadata: Record<string, unknown>;
};

/**
 * Takes work off the invoice that billed it: each line is released (it stays
 * on the issued document) and the time entries and expenses it billed return
 * to approved and unbilled. Each write is conditional on the work still being
 * billed there, so it is released exactly once.
 */
const releaseBilledWork = async (
  tx: Transaction,
  {
    originalInvoiceId,
    work,
    metadata,
    matterLocks,
    lockedTimeEntryIds,
    now,
    recordAuditEvent,
  }: ReleaseBilledWorkOptions,
): Promise<Result<void, HandlerError>> => {
  if (work.lines.length === 0) {
    return Result.ok(undefined);
  }
  if (work.timeEntryIds.some((id) => !lockedTimeEntryIds.has(id))) {
    return Result.err(creditedWorkChanged());
  }
  const lineIds = work.lines.map((line) => line.id);
  const released = await tx
    .update(invoiceLines)
    .set({ releasedAt: now, updatedAt: now })
    .where(
      and(
        eq(invoiceLines.invoiceId, originalInvoiceId),
        inArray(invoiceLines.id, lineIds),
        isNull(invoiceLines.releasedAt),
      ),
    )
    .returning({ id: invoiceLines.id });
  const entries =
    work.timeEntryIds.length === 0
      ? []
      : await releaseInvoiceTimeEntries(tx, {
          matterLocks,
          entries: {
            type: "credited",
            originalInvoiceId,
            timeEntryIds: work.timeEntryIds,
          },
          recordAuditEvent,
        });
  const releasedExpenses =
    work.expenseIds.length === 0
      ? []
      : await releaseInvoiceExpenses(tx, {
          invoiceId: originalInvoiceId,
          selection: { type: "credited", expenseIds: work.expenseIds },
          recordAuditEvent,
        });
  if (
    released.length !== lineIds.length ||
    entries.length !== new Set(work.timeEntryIds).size ||
    releasedExpenses.length !== new Set(work.expenseIds).size
  ) {
    return Result.err(creditedWorkChanged());
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
    resourceId: originalInvoiceId,
    metadata,
    changes: { linesReleased: { old: null, new: lineIds } },
  });
  await recordBillingCapCrossingsForMatters(tx, {
    workspaceIds: work.lines.map((line) => line.workspaceId),
    recordAuditEvent,
  });
  return Result.ok(undefined);
};

type ReleaseCreditedWorkOptions = ReleaseWorkScope & {
  creditNote: {
    id: SafeId<"invoice">;
    originalInvoiceId: SafeId<"invoice"> | null;
  };
};

/** What makes an invoice that a live one replaces free to be taken back. */
export const LIVE_REPLACEMENT_STEP =
  "Delete the replacement with invoices.delete, or void it with invoices.transition once it is issued; then try again.";

/**
 * The invoice that replaces this one and is neither deleted nor voided, as a
 * refusal names it: it charges the client for the work billed here, so this
 * one can be neither deleted, voided nor reverted. Correcting takes the
 * invoice's lock, so under it a replacement cannot appear unseen.
 */
export const readLiveReplacement = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
): Promise<string | null> => {
  const [replacement] = await tx
    .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber })
    .from(invoices)
    .where(
      and(
        eq(invoices.correctsInvoiceId, originalInvoiceId),
        ne(invoices.status, INVOICE_STATUS.VOID),
      ),
    )
    .limit(1);
  if (replacement === undefined) {
    return null;
  }
  return replacement.invoiceNumber === null
    ? `draft ${replacement.id}`
    : `${replacement.invoiceNumber} (${replacement.id})`;
};

/**
 * Issuing a credit note takes back what its `credited_line` lines credit in
 * full, unless a live replacement still charges that work: then removing the
 * replacement releases it (`releaseReplacedWork`). The two cannot miss each
 * other: both hold the credit note's lock.
 */
export const releaseCreditedWork = async (
  tx: Transaction,
  { creditNote, ...scope }: ReleaseCreditedWorkOptions,
): Promise<Result<void, HandlerError>> => {
  const work = await readNoteWork(
    tx,
    creditNote.id,
    eq(originalLine.id, invoiceLines.creditedLineId),
  );
  if (work.lines.length === 0) {
    return Result.ok(undefined);
  }
  const originalInvoiceId =
    creditNote.originalInvoiceId ??
    panic("A credit note with credited lines has no original");
  if ((await readLiveReplacement(tx, originalInvoiceId)) !== null) {
    return Result.ok(undefined);
  }
  return await releaseBilledWork(tx, {
    ...scope,
    originalInvoiceId,
    work,
    metadata: { creditNoteId: creditNote.id },
  });
};

/**
 * What makes an issued credit note final. One that credits a whole line is: a
 * line is credited in full once for good. So is one that credits a line
 * released since, whose work could be billed twice.
 */
const finalCredit = or(
  isNotNull(invoiceLines.creditedLineId),
  isNotNull(originalLine.releasedAt),
);

/** Which of these credit notes can no longer be taken back once issued. */
export const readFinalCreditNotes = async (
  tx: Transaction,
  creditNoteIds: readonly SafeId<"invoice">[],
): Promise<ReadonlySet<SafeId<"invoice">>> => {
  if (creditNoteIds.length === 0) {
    return new Set();
  }
  const final = await tx
    .selectDistinct({ id: invoiceLines.invoiceId })
    .from(invoiceLines)
    .innerJoin(originalLine, creditsOriginalLine)
    .where(and(inArray(invoiceLines.invoiceId, creditNoteIds), finalCredit))
    .limit(creditNoteIds.length);
  return new Set(final.map(({ id }) => id));
};

export const ISSUED_CREDIT_STATUSES = [
  INVOICE_STATUS.FINALIZED,
  INVOICE_STATUS.SENT,
  INVOICE_STATUS.PAID,
];

/** The original's lines that credit notes credit, in full or in part. */
const readCreditedLines = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
  creditNotes: "not void" | "issued" | "final",
): Promise<ReadonlySet<SafeId<"invoiceLine">>> => {
  const finalNotes = tx
    .select({ id: invoiceLines.invoiceId })
    .from(invoices)
    .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
    .innerJoin(originalLine, creditsOriginalLine)
    .where(
      and(
        eq(invoices.originalInvoiceId, originalInvoiceId),
        inArray(invoices.status, ISSUED_CREDIT_STATUSES),
        finalCredit,
      ),
    );
  const read = await readBounded(
    tx
      .selectDistinct({ id: originalLine.id })
      .from(invoices)
      .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
      .innerJoin(
        originalLine,
        and(eq(originalLine.invoiceId, originalInvoiceId), creditsOriginalLine),
      )
      .where(
        and(
          eq(invoices.originalInvoiceId, originalInvoiceId),
          creditNotes === "issued"
            ? inArray(invoices.status, ISSUED_CREDIT_STATUSES)
            : ne(invoices.status, INVOICE_STATUS.VOID),
          creditNotes === "final"
            ? inArray(invoices.id, finalNotes)
            : undefined,
        ),
      ),
    LIMITS.invoiceLinesPerInvoice,
  );
  return read.type === "overflow"
    ? panic("An invoice holds more lines than the line limit")
    : new Set(read.rows.map((line) => line.id));
};

/** The original's lines whose work was not released, also those at no charge. */
const readBillingLines = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
) => {
  const read = await readBounded(
    tx
      .select({
        ...BILLED_LINE_COLUMNS,
        description: originalLine.description,
        netAmount: originalLine.netAmount,
        vatAmount: originalLine.vatAmount,
        vatRateBps: originalLine.vatRateBps,
        vatTreatment: originalLine.vatTreatment,
        exemptionReason: originalLine.exemptionReason,
      })
      .from(originalLine)
      .where(
        and(
          eq(originalLine.invoiceId, originalInvoiceId),
          isNull(originalLine.releasedAt),
        ),
      )
      .orderBy(asc(originalLine.position), asc(originalLine.id)),
    LIMITS.invoiceLinesPerInvoice,
  );
  return read.type === "overflow"
    ? panic("An invoice holds more lines than the line limit")
    : read.rows;
};

type BillingLine = Awaited<ReturnType<typeof readBillingLines>>[number];

const issuedCredit = inArray(invoices.status, ISSUED_CREDIT_STATUSES);

/** Issued before, then reverted: such a note is never changed, only issued again. */
const reopenedCredit = and(
  eq(invoices.status, INVOICE_STATUS.DRAFT),
  isNotNull(invoices.finalizedAt),
);

/**
 * The lines that the counted credit notes credit to the full net amount,
 * which for a line at no charge takes a whole-line credit of zero. VAT rounded
 * over several partial credits can end a cent off with nothing left to credit,
 * and must not keep the work from being billed again.
 */
const readFullyCredited = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
  counted: SQL | undefined = issuedCredit,
): Promise<ReadonlySet<SafeId<"invoiceLine">>> => {
  const read = await readBounded(
    tx
      .select({ id: originalLine.id })
      .from(invoices)
      .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
      .innerJoin(
        originalLine,
        and(eq(originalLine.invoiceId, originalInvoiceId), creditsOriginalLine),
      )
      .where(
        and(
          eq(invoices.originalInvoiceId, originalInvoiceId),
          eq(invoices.organizationId, originalLine.organizationId),
          counted,
        ),
      )
      .groupBy(originalLine.id, originalLine.netAmount)
      .having(
        sql`sum(abs(${invoiceLines.netAmount})) = ${originalLine.netAmount}`,
      ),
    LIMITS.invoiceLinesPerInvoice,
  );
  return read.type === "overflow"
    ? panic("An invoice holds more lines than the line limit")
    : new Set(read.rows.map((line) => line.id));
};

type ConvertibleCredit = {
  creditNoteId: SafeId<"invoice">;
  /** Credit-note lines by the original line each credits in full. */
  lineIds: ReadonlyMap<SafeId<"invoiceLine">, SafeId<"invoiceLine">>;
};

/**
 * The never-issued credit note a correction wrote, while nobody has changed
 * it: one line for each billing line, with its text, its whole net amount and
 * its VAT treatment, under the original's particulars. An edit to any of that
 * makes the note the person's own. Of an unchanged note, a line converts only
 * when its VAT also equals the original's to the cent.
 */
const readUnchangedCorrectionNote = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
  billing: readonly BillingLine[],
): Promise<ConvertibleCredit | null> => {
  // Of two drafts, neither is known to be the one the correction wrote.
  const drafts = await readBounded(
    tx
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.originalInvoiceId, originalInvoiceId),
          eq(invoices.status, INVOICE_STATUS.DRAFT),
          isNull(invoices.finalizedAt),
        ),
      ),
    1,
  );
  if (drafts.type === "overflow") {
    return null;
  }
  const [draft] = drafts.rows;
  if (draft === undefined) {
    return null;
  }
  const [corrected] = await tx
    .select()
    .from(invoices)
    .where(eq(invoices.id, originalInvoiceId))
    .limit(1);
  if (corrected === undefined) {
    return panic("A credit note's original disappeared");
  }
  if (
    draft.invoiceNumber !== null ||
    draft.reference !== null ||
    draft.notes !== null ||
    draft.dueDate !== null ||
    draft.taxableSupplyDate !== draft.invoiceDate ||
    draft.language !== corrected.language ||
    draft.sellerProfileId !== corrected.sellerProfileId ||
    !Bun.deepEquals(buyerSnapshotOf(draft), buyerSnapshotOf(corrected))
  ) {
    return null;
  }
  const read = await readBounded(
    tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, draft.id)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (read.type === "overflow") {
    return panic("A credit note holds more lines than an invoice may");
  }
  const credits = new Map(
    read.rows.map((line) => [line.amountCreditedLineId, line] as const),
  );
  if (
    read.rows.length !== billing.length ||
    credits.size !== read.rows.length
  ) {
    return null;
  }
  const lineIds = new Map<SafeId<"invoiceLine">, SafeId<"invoiceLine">>();
  for (const original of billing) {
    const credit = credits.get(original.id);
    if (
      credit === undefined ||
      credit.description !== original.description ||
      parseDecimalToken(credit.quantity).unwrapOr(null) !== 1 ||
      credit.unit !== null ||
      credit.unitPrice !== original.netAmount ||
      Math.abs(credit.netAmount) !== original.netAmount ||
      credit.vatRateBps !== original.vatRateBps ||
      credit.vatTreatment !== original.vatTreatment ||
      credit.exemptionReason !== original.exemptionReason
    ) {
      return null;
    }
    if (Math.abs(credit.vatAmount) === Math.abs(original.vatAmount)) {
      lineIds.set(original.id, credit.id);
    }
  }
  return lineIds.size === 0 ? null : { creditNoteId: draft.id, lineIds };
};

type Replacement = {
  id: SafeId<"invoice">;
  correctsInvoiceId: SafeId<"invoice"> | null;
};

/**
 * Work corrected by a credit note and a replacement stays billed on the
 * original while the original or the replacement charges it. This is what is
 * left on the original once the replacement is gone.
 */
const readWorkWithoutReplacement = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
) => {
  const billing = await readBillingLines(tx, originalInvoiceId);
  const fullyCredited =
    billing.length === 0
      ? new Set<SafeId<"invoiceLine">>()
      : await readFullyCredited(tx, originalInvoiceId);
  const credited = billing.filter((line) => fullyCredited.has(line.id));
  const owed = billing.filter(
    (line) => !fullyCredited.has(line.id) && line.netAmount > 0,
  );
  // The note credits every line with an amount, so any line another issued note
  // already credits in full means this is not the correction as it was made.
  const convertible =
    owed.length === 0 || credited.length > 0
      ? null
      : await readUnchangedCorrectionNote(tx, originalInvoiceId, owed);
  return { credited, owed, convertible };
};

type CreditedInvoiceWork = {
  /**
   * Work that issued credit notes credit by its whole amount while it stays
   * billed: `voidable` when the credit notes of some of it can all be voided,
   * so that it can be credited as a whole line instead; `final` when none can.
   */
  creditedInFull: "none" | "voidable" | "final";
  /**
   * Whether issued credit notes that can all be voided credit some work short
   * of its whole net amount, as rounded VAT can leave it.
   */
  voidableInPart: boolean;
  uncredited: UncreditedWork;
};

/**
 * Work on no credit note yet: `creditable` as whole lines, or waiting until
 * `handwritten_credit`, notes with lines written by hand that use up the
 * amount, is voided; `kept` when voiding those would not leave enough.
 */
type UncreditedWork = "none" | "creditable" | "handwritten_credit" | "kept";

const readUncreditedWork = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
  lines: readonly Pick<BillingLine, "netAmount" | "vatAmount">[],
): Promise<UncreditedWork> => {
  if (lines.length === 0) {
    return "none";
  }
  const [original] = await tx
    .select({ totalAmount: invoices.totalAmount })
    .from(invoices)
    .where(eq(invoices.id, originalInvoiceId))
    .limit(1);
  if (original === undefined) {
    return panic("A credited invoice disappeared");
  }
  const notes = await readBounded(
    tx
      .select({ id: invoices.id, totalAmount: invoices.totalAmount })
      .from(invoices)
      .where(
        and(eq(invoices.originalInvoiceId, originalInvoiceId), issuedCredit),
      ),
    LIMITS.invoicesPerWorkspace,
  );
  if (notes.type === "overflow") {
    return panic(
      "An invoice has more credit notes than a matter holds invoices",
    );
  }
  const creditOf = (credits: typeof notes.rows) =>
    credits.reduce((sum, note) => sum + Math.abs(note.totalAmount), 0);
  const total = Math.abs(original.totalAmount);
  const left = total - creditOf(notes.rows);
  // Beside a discount line the work can come to more than the invoice does.
  const needed = Math.min(
    total,
    lines.reduce((sum, line) => sum + line.netAmount + line.vatAmount, 0),
  );
  if (needed <= left) {
    return "creditable";
  }
  const noteIds = notes.rows.map(({ id }) => id);
  const final = await readFinalCreditNotes(tx, noteIds);
  const handwritten = new Set(
    (
      await tx
        .selectDistinct({ invoiceId: invoiceLines.invoiceId })
        .from(invoiceLines)
        .where(
          and(
            inArray(invoiceLines.invoiceId, noteIds),
            isNull(invoiceLines.creditedLineId),
            isNull(invoiceLines.amountCreditedLineId),
          ),
        )
    ).map(({ invoiceId }) => invoiceId),
  );
  const freed = creditOf(
    notes.rows.filter(({ id }) => handwritten.has(id) && !final.has(id)),
  );
  return needed <= left + freed ? "handwritten_credit" : "kept";
};

/** How the recorded work that a credited invoice still bills can be freed. */
export const readCreditedInvoiceWork = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
): Promise<CreditedInvoiceWork> => {
  const billing = (await readBillingLines(tx, originalInvoiceId)).filter(
    billsRecordedWork,
  );
  if (billing.length === 0) {
    return {
      creditedInFull: "none",
      voidableInPart: false,
      uncredited: "none",
    };
  }
  const fullyCredited = await readFullyCredited(tx, originalInvoiceId);
  const credited = await readCreditedLines(tx, originalInvoiceId, "not void");
  const uncredited = await readUncreditedWork(
    tx,
    originalInvoiceId,
    billing.filter((line) => !credited.has(line.id)),
  );
  const final = await readCreditedLines(tx, originalInvoiceId, "final");
  const issued = await readCreditedLines(tx, originalInvoiceId, "issued");
  const voidableInPart = billing.some(
    ({ id }) => issued.has(id) && !fullyCredited.has(id) && !final.has(id),
  );
  const held = billing.filter((line) => fullyCredited.has(line.id));
  if (held.length === 0) {
    return { creditedInFull: "none", voidableInPart, uncredited };
  }
  return {
    creditedInFull: held.some((line) => !final.has(line.id))
      ? "voidable"
      : "final",
    voidableInPart,
    uncredited,
  };
};

/** Original lines that a draft credit note already credits as whole lines. */
const readDraftFullCredits = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
) => {
  const read = await readBounded(
    tx
      .select({ creditNoteId: invoices.id, lineId: originalLine.id })
      .from(invoices)
      .innerJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
      .innerJoin(originalLine, eq(originalLine.id, invoiceLines.creditedLineId))
      .where(
        and(
          eq(invoices.originalInvoiceId, originalInvoiceId),
          eq(invoices.status, INVOICE_STATUS.DRAFT),
        ),
      ),
    LIMITS.invoiceLinesPerInvoice,
  );
  return read.type === "overflow"
    ? panic("An invoice holds more lines than the line limit")
    : read.rows;
};

/** A charge typed by hand bills no time entry or expense. */
const billsRecordedWork = (line: BilledLine) =>
  line.timeEntryId !== null ||
  line.expenseId !== null ||
  line.billingPurpose === INVOICE_BILLING_PURPOSE.FLAT_FEE;

/** What deleting or voiding this invoice does to the work it stands for. */
export const readInvoiceWorkOnRemoval = async (
  tx: Transaction,
  replacement: Replacement,
): Promise<InvoiceWorkOnRemoval> => {
  if (replacement.correctsInvoiceId === null) {
    return { type: "freed" };
  }
  const [original] = await tx
    .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber })
    .from(invoices)
    .where(eq(invoices.id, replacement.correctsInvoiceId))
    .limit(1);
  if (original === undefined) {
    return panic("A replacement's original disappeared");
  }
  const { credited, owed, convertible } = await readWorkWithoutReplacement(
    tx,
    original.id,
  );
  const named = {
    invoiceId: original.id,
    invoiceNumber: original.invoiceNumber,
  };
  const owedWork = owed.filter(billsRecordedWork);
  if (owedWork.length === 0) {
    return { type: "freed" };
  }
  // The draft credit note whose issue frees each line, once this one is gone.
  const freedBy = new Map(
    convertible === null
      ? (await readDraftFullCredits(tx, original.id)).map(
          (credit) => [credit.lineId, credit.creditNoteId] as const,
        )
      : [...convertible.lineIds.keys()].map(
          (lineId) => [lineId, convertible.creditNoteId] as const,
        ),
  );
  if (
    credited.some(billsRecordedWork) ||
    owedWork.some((line) => freedBy.has(line.id))
  ) {
    const [creditNoteId, ...others] = new Set(
      owedWork.map((line) => freedBy.get(line.id)),
    );
    return creditNoteId !== undefined &&
      others.length === 0 &&
      !credited.some(billsRecordedWork)
      ? { type: "freed_when_credited", ...named, creditNoteId }
      : { type: "partly_freed", ...named };
  }
  const creditedOnceReissued = await readFullyCredited(
    tx,
    original.id,
    or(issuedCredit, reopenedCredit),
  );
  return {
    type: owedWork.some((line) => creditedOnceReissued.has(line.id))
      ? "freed_when_reissued"
      : "stays_billed",
    ...named,
  };
};

/**
 * The entries billed on the invoice this one replaces. Removing the
 * replacement may release them, so the caller locks them with its own, before
 * any invoice row.
 */
export const readReplacedEntryIds = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
): Promise<SafeId<"timeEntry">[]> => {
  const read = await readBounded(
    tx
      .select({ id: timeEntries.id })
      .from(invoices)
      .innerJoin(
        timeEntries,
        eq(timeEntries.invoiceId, invoices.correctsInvoiceId),
      )
      .where(eq(invoices.id, invoiceId)),
    LIMITS.timeEntriesPerWorkspace,
  );
  return read.type === "overflow"
    ? panic("An invoice bills more entries than a matter holds")
    : read.rows.map((entry) => entry.id);
};

type ReleaseReplacedWorkOptions = ReleaseWorkScope & {
  replacement: Replacement;
  workspaceId: SafeId<"workspace">;
};

/**
 * Deleting or voiding a replacement leaves nothing that charges the work the
 * original's credit notes already credit in full, so that work is released.
 * While the correction's credit note is an unchanged draft, its lines become
 * full credits instead, and issuing it releases the work.
 *
 * Runs under the replacement's lock. Credit notes lock before their original,
 * as issuing or voiding one does.
 */
export const releaseReplacedWork = async (
  tx: Transaction,
  { replacement, workspaceId, ...scope }: ReleaseReplacedWorkOptions,
): Promise<Result<void, HandlerError>> => {
  const originalInvoiceId = replacement.correctsInvoiceId;
  if (originalInvoiceId === null) {
    return Result.ok(undefined);
  }
  const creditNotes = await lockInvoiceCreditNotes(tx, {
    originalInvoiceId,
    workspaceId,
  });
  const creditNoteIds = creditNotes
    .filter((note) =>
      ISSUED_CREDIT_STATUSES.some((status) => status === note.status),
    )
    .map((note) => note.id);
  const [original] = await lockOriginalInvoice(tx, {
    invoiceId: originalInvoiceId,
    workspaceId,
  });
  if (original === undefined) {
    return panic("A replacement's original is not in its matter");
  }
  const { credited, convertible } = await readWorkWithoutReplacement(
    tx,
    originalInvoiceId,
  );
  const released = await releaseBilledWork(tx, {
    ...scope,
    originalInvoiceId,
    work: await workBilledBy(tx, credited),
    metadata: { creditNoteIds, replacementInvoiceId: replacement.id },
  });
  if (released.isErr() || convertible === null) {
    return released;
  }
  const lineIds = [...convertible.lineIds.values()];
  await tx
    .update(invoiceLines)
    .set({
      source: INVOICE_LINE_SOURCE.CREDITED_LINE,
      quantity: sql`${originalLine.quantity}`,
      unit: sql`${originalLine.unit}`,
      unitPrice: sql`${originalLine.unitPrice}`,
      recordedQuantity: sql`${originalLine.quantity}`,
      recordedUnit: sql`${originalLine.unit}`,
      recordedUnitPrice: sql`${originalLine.unitPrice}`,
      creditedLineId: sql`${originalLine.id}`,
      amountCreditedLineId: null,
      updatedAt: scope.now,
    })
    .from(originalLine)
    .where(
      and(
        eq(invoiceLines.invoiceId, convertible.creditNoteId),
        inArray(invoiceLines.id, lineIds),
        eq(originalLine.id, invoiceLines.amountCreditedLineId),
      ),
    );
  // Only the lines changed. Any write moves the note's version (`rowVersion`),
  // so an edit that read the old lines is refused; this one changes no value.
  await tx
    .update(invoices)
    .set({ originalInvoiceId })
    .where(
      and(
        eq(invoices.id, convertible.creditNoteId),
        eq(invoices.status, INVOICE_STATUS.DRAFT),
      ),
    );
  await scope.recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
    resourceId: convertible.creditNoteId,
    metadata: { originalInvoiceId, replacementInvoiceId: replacement.id },
    changes: { linesCreditedInFull: { old: null, new: lineIds } },
  });
  return Result.ok(undefined);
};
