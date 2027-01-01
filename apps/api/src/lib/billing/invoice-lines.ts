import { panic, Result } from "better-result";
import { and, asc, eq, isNull, max, notExists, sql } from "drizzle-orm";
import * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  INVOICE_HOUR_UNIT,
  INVOICE_LINE_INPUT_LIMITS,
  INVOICE_LINE_QUANTITY_PATTERN,
  INVOICE_LINE_SOURCE,
  type InvoiceLineSource,
} from "@stll/api-contract";
import { compareCodeUnit } from "@stll/collation";
import {
  calculateDocumentTotals,
  calculateLineNetAmount,
} from "@stll/invoicing";
import type {
  InvoiceDocumentType,
  InvoiceLineInput,
  InvoiceTotals,
  VatTreatment,
} from "@stll/invoicing";
import { applyMarkupCents, timeEntryAmount } from "@stll/money";

import {
  expenses,
  INVOICE_ATTACHMENT,
  INVOICE_BILLING_PURPOSE,
  INVOICE_STATUS,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoices,
  timeEntries,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
  type FieldDiffs,
} from "@/api/lib/audit-log";
import { recordBillingCapCrossings } from "@/api/lib/billing/arrangements";
import {
  type DeductionAmountRow,
  deductionAmountsOf,
} from "@/api/lib/billing/invoice-advance-deductions";
import { checkInvoiceBillingArrangement } from "@/api/lib/billing/invoice-arrangements";
import {
  invoiceContentMutationRefusal,
  validateInvoiceDocument,
} from "@/api/lib/billing/invoice-document-type";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import type { SafeId } from "@/api/lib/branded-types";
import { lockInvoiceInStatus } from "@/api/lib/db/aggregate-lock";
import type { InvoiceMatterLocks } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { cents, type CentsAmount } from "@/api/lib/money";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { typedPgArray } from "@/api/lib/search/sql";

/** Stored quantity scale: `invoice_lines.quantity` is `numeric(18, 4)`. */
const QUANTITY_SCALE = INVOICE_LINE_INPUT_LIMITS.quantityScale;
const QUANTITY_FACTOR = 10 ** QUANTITY_SCALE;
const LINE_DESCRIPTION_MAX_CHARS =
  INVOICE_LINE_INPUT_LIMITS.descriptionMaxChars;

export const tInvoiceLineQuantity = v.pipe(
  v.string(),
  v.regex(new RegExp(INVOICE_LINE_QUANTITY_PATTERN, "u")),
  v.description(
    'Non-negative decimal quantity with a dot and at most four decimals, e.g. "1.5"',
  ),
);

export const tVatRateBps = v.pipe(
  v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10_000)),
  v.description("VAT rate in basis points: 2100 is 21 %"),
);

// No default: a line patch that omits the treatment leaves it as it is rather
// than resetting it to `domestic_vat`.
export const tVatTreatment = v.picklist([
  "domestic_vat",
  "not_vat_payer",
  "outside_scope",
  "reverse_charge",
  "exempt",
]);

/**
 * The statutory exemption basis a line prints; it must carry text, so a
 * whitespace-only value cannot stand in for the basis finalize requires.
 */
export const tExemptionReason = v.nullable(
  v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(INVOICE_LINE_INPUT_LIMITS.exemptionReasonMaxChars),
    v.regex(/\S/u),
  ),
);

true satisfies [VatTreatment] extends [v.InferOutput<typeof tVatTreatment>]
  ? [v.InferOutput<typeof tVatTreatment>] extends [VatTreatment]
    ? true
    : never
  : never;

export const tLineDescription = v.pipe(
  v.string(),
  v.minLength(INVOICE_LINE_INPUT_LIMITS.descriptionMinChars),
  v.maxLength(LINE_DESCRIPTION_MAX_CHARS),
);

export const tLineUnit = v.pipe(
  v.string(),
  v.minLength(INVOICE_LINE_INPUT_LIMITS.descriptionMinChars),
  v.maxLength(INVOICE_LINE_INPUT_LIMITS.unitMaxChars),
);

export type LineVat = {
  vatRateBps: number;
  vatTreatment: VatTreatment;
  exemptionReason: string | null;
};

/**
 * Invoices written before invoice lines existed stored one total without VAT.
 * Lines derived from such a total state 0 %, so the total stays as stored. A
 * line for newly billed work takes its VAT from `invoiceLineVat` instead.
 */
const LEGACY_INVOICE_LINE_VAT = {
  vatRateBps: 0,
  vatTreatment: "domestic_vat",
  exemptionReason: null,
} as const satisfies LineVat;

export type InvoiceLineDraft = LineVat & {
  description: string;
  quantity: string;
  unit: string | null;
  unitPrice: CentsAmount;
  netAmount: CentsAmount;
  source: InvoiceLineSource;
  billingPurpose: (typeof invoiceLines.$inferSelect)["billingPurpose"];
  timeEntryId: SafeId<"timeEntry"> | null;
  expenseId: SafeId<"expense"> | null;
  credit: { type: LineCredit["type"]; lineId: SafeId<"invoiceLine"> } | null;
  recordedDescription?: string;
};

type RecordedLineColumns = Pick<
  typeof invoiceLines.$inferSelect,
  | "recordedDescription"
  | "recordedQuantity"
  | "recordedUnit"
  | "recordedUnitPrice"
  | "recordedNetAmount"
  | "description"
  | "quantity"
  | "unit"
  | "unitPrice"
  | "netAmount"
>;

export const recordedLineValues = (line: RecordedLineColumns) => ({
  recordedDescription: line.recordedDescription ?? line.description,
  recordedQuantity: line.recordedQuantity ?? line.quantity,
  recordedUnit:
    line.recordedDescription === null ? line.unit : line.recordedUnit,
  recordedUnitPrice: line.recordedUnitPrice ?? line.unitPrice,
  recordedNetAmount: line.recordedNetAmount ?? cents(Math.abs(line.netAmount)),
});

type CreditColumns = Pick<
  typeof invoiceLines.$inferSelect,
  "creditedLineId" | "amountCreditedLineId"
>;

export const storedLineCredit = ({
  creditedLineId,
  amountCreditedLineId,
}: CreditColumns): InvoiceLineDraft["credit"] => {
  if (creditedLineId !== null) {
    return { type: "full", lineId: creditedLineId };
  }
  return amountCreditedLineId === null
    ? null
    : { type: "amount", lineId: amountCreditedLineId };
};

const creditColumns = (credit: InvoiceLineDraft["credit"]): CreditColumns => {
  if (credit === null) {
    return { creditedLineId: null, amountCreditedLineId: null };
  }
  switch (credit.type) {
    case "full":
      return { creditedLineId: credit.lineId, amountCreditedLineId: null };
    case "amount":
      return { creditedLineId: null, amountCreditedLineId: credit.lineId };
    default:
      credit.type satisfies never;
      return panic("Unknown credit line kind");
  }
};

type PricedLine = InvoiceLineDraft & {
  vatAmount: CentsAmount;
  grossAmount: CentsAmount;
};

/** Hours for billed minutes, rounded half up to the stored scale. */
export const hoursQuantity = (billedMinutes: number): string => {
  const scaled = Math.floor((billedMinutes * QUANTITY_FACTOR * 2 + 60) / 120);
  const whole = Math.floor(scaled / QUANTITY_FACTOR);
  const fraction = (scaled % QUANTITY_FACTOR)
    .toString()
    .padStart(QUANTITY_SCALE, "0")
    .replace(/(?<!0)0+$/u, "");
  return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
};

/** First non-blank candidate, bounded to what a line stores. */
const lineDescription = (...candidates: (string | null | undefined)[]) => {
  const text = candidates.find(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0,
  );
  return (text ?? "-").slice(0, LINE_DESCRIPTION_MAX_CHARS);
};

type TimeEntryForLine = {
  id: SafeId<"timeEntry">;
  billedMinutes: number;
  rateAtEntry: CentsAmount;
  /** Token-authorized reads put the selected document description in invoiceNarrative. */
  narrative?: string;
  invoiceNarrative: string | null;
  noCharge: boolean;
};

/**
 * The net amount is the entry's own billed amount from its minutes, not the
 * rounded hour quantity times the rate: minutes that are not whole hundredths
 * of an hour would otherwise bill a different amount than the entry shows.
 */
export const timeEntryLineDraft = (
  entry: TimeEntryForLine,
  vat: LineVat,
  description?: string,
): InvoiceLineDraft => ({
  description: lineDescription(
    description,
    entry.invoiceNarrative,
    entry.narrative,
  ),
  recordedDescription: lineDescription(entry.invoiceNarrative, entry.narrative),
  quantity: hoursQuantity(entry.billedMinutes),
  unit: INVOICE_HOUR_UNIT,
  unitPrice: entry.noCharge ? cents(0) : entry.rateAtEntry,
  netAmount: timeEntryAmount(entry),
  ...vat,
  source: INVOICE_LINE_SOURCE.TIME_ENTRY,
  billingPurpose: INVOICE_BILLING_PURPOSE.ORDINARY,
  timeEntryId: entry.id,
  expenseId: null,
  credit: null,
});

type ExpenseForLine = {
  id: SafeId<"expense">;
  amount: CentsAmount;
  markup: number;
  description: string;
  invoiceDescription: string | null;
};

export const expenseLineDraft = (
  expense: ExpenseForLine,
  vat: LineVat,
  description?: string,
): InvoiceLineDraft => {
  const amount = applyMarkupCents({
    amountCents: expense.amount,
    markupPercent: expense.markup,
  });
  return {
    description: lineDescription(
      description,
      expense.invoiceDescription,
      expense.description,
    ),
    recordedDescription: lineDescription(
      expense.invoiceDescription,
      expense.description,
    ),
    quantity: "1",
    unit: null,
    unitPrice: amount,
    netAmount: amount,
    ...vat,
    source: INVOICE_LINE_SOURCE.EXPENSE,
    billingPurpose: INVOICE_BILLING_PURPOSE.ORDINARY,
    timeEntryId: null,
    expenseId: expense.id,
    credit: null,
  };
};

export type AttachedEntryLineDraftsOptions = {
  timeEntryRows: readonly (TimeEntryForLine & { dateWorked: string })[];
  expenseRows: readonly (ExpenseForLine & { dateIncurred: string })[];
  vat: LineVat;
};

/**
 * Lines for entries just attached to an invoice: time entries by date worked,
 * then expenses by date incurred, each tie broken by id. Line positions follow
 * this order, so the invoice document lists work chronologically whatever
 * order the claiming `UPDATE ... RETURNING` produced.
 */
export const attachedEntryLineDrafts = ({
  timeEntryRows,
  expenseRows,
  vat,
}: AttachedEntryLineDraftsOptions) => [
  ...timeEntryRows
    .toSorted(
      (left, right) =>
        compareCodeUnit(left.dateWorked, right.dateWorked) ||
        compareCodeUnit(left.id, right.id),
    )
    .map((entry) => timeEntryLineDraft(entry, vat)),
  ...expenseRows
    .toSorted(
      (left, right) =>
        compareCodeUnit(left.dateIncurred, right.dateIncurred) ||
        compareCodeUnit(left.id, right.id),
    )
    .map((expense) => expenseLineDraft(expense, vat)),
];

export const manualLineDraft = (
  input: LineVat & {
    description: string;
    quantity: string;
    unit: string | null;
    unitPrice: CentsAmount;
  },
): Result<InvoiceLineDraft, HandlerError> => {
  const netAmount = calculateLineNetAmount({
    quantity: input.quantity,
    unitPriceMinor: input.unitPrice,
  });
  if (netAmount.isErr()) {
    return Result.err(
      new HandlerError({ status: 400, message: netAmount.error.message }),
    );
  }
  return Result.ok({
    ...input,
    netAmount: netAmount.value,
    source: INVOICE_LINE_SOURCE.MANUAL,
    billingPurpose: INVOICE_BILLING_PURPOSE.ORDINARY,
    timeEntryId: null,
    expenseId: null,
    credit: null,
  });
};

/** The stored original line a credit-note line is drafted from. */
export type CreditableLine = LineVat & {
  id: SafeId<"invoiceLine">;
  description: string;
  quantity: string;
  unit: string | null;
  unitPrice: CentsAmount;
  netAmount: CentsAmount;
};

export type LineCredit =
  { type: "full" } | { type: "amount"; netAmount: CentsAmount };

/**
 * A credit-note line for one original line: in full, it mirrors the original
 * and names it, so issuing the credit note releases the work it billed; an
 * amount is a manual correction at the original's VAT that releases nothing.
 */
export const creditLineDraft = (
  original: CreditableLine,
  credit: LineCredit,
): InvoiceLineDraft => {
  const vat = {
    vatRateBps: original.vatRateBps,
    vatTreatment: original.vatTreatment,
    exemptionReason: original.exemptionReason,
  };
  switch (credit.type) {
    case "full":
      return {
        description: original.description,
        quantity: original.quantity,
        unit: original.unit,
        unitPrice: original.unitPrice,
        netAmount: cents(Math.abs(original.netAmount)),
        ...vat,
        source: INVOICE_LINE_SOURCE.CREDITED_LINE,
        billingPurpose: INVOICE_BILLING_PURPOSE.ORDINARY,
        timeEntryId: null,
        expenseId: null,
        credit: { type: credit.type, lineId: original.id },
      };
    case "amount":
      return {
        description: original.description,
        quantity: "1",
        unit: null,
        unitPrice: credit.netAmount,
        netAmount: credit.netAmount,
        ...vat,
        source: INVOICE_LINE_SOURCE.MANUAL,
        billingPurpose: INVOICE_BILLING_PURPOSE.ORDINARY,
        timeEntryId: null,
        expenseId: null,
        credit: { type: credit.type, lineId: original.id },
      };
    default:
      credit satisfies never;
      return panic("Unknown credit line kind");
  }
};

type LineAmountInput = Pick<LineVat, "vatRateBps" | "vatTreatment"> & {
  description: string;
  netAmount: CentsAmount;
};

const toLineInput = (line: LineAmountInput): InvoiceLineInput => ({
  description: line.description,
  netAmountMinor: cents(Math.abs(line.netAmount)),
  vatRateBps: line.vatRateBps,
  vatTreatment: line.vatTreatment,
});

/** VAT and gross of each line, from `calculateDocumentTotals`. */
export const priceLines = (
  drafts: readonly InvoiceLineDraft[],
  documentType: InvoiceDocumentType = "invoice",
): Result<PricedLine[], HandlerError> => {
  const calculated = calculateDocumentTotals({
    documentType,
    lines: drafts.map(toLineInput),
    advanceDeductions: [],
  });
  if (calculated.isErr()) {
    return Result.err(
      new HandlerError({ status: 400, message: calculated.error.message }),
    );
  }
  const priced: PricedLine[] = [];
  for (const [index, draft] of drafts.entries()) {
    const line = calculated.value.lines[index];
    if (!line) {
      return panic("Pricing invoice drafts returned fewer lines than supplied");
    }
    priced.push({
      ...draft,
      netAmount: line.netAmountMinor,
      vatAmount: line.vatAmountMinor,
      grossAmount: line.grossAmountMinor,
    });
  }
  return Result.ok(priced);
};

type InvoiceScope = {
  invoiceId: SafeId<"invoice">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/** A credit line on a matter its original invoice does not bill. */
const creditOutsideOriginalMattersRefusal = () =>
  new HandlerError({
    status: 422,
    message: "A credit note can only credit matters its original invoice bills",
  });

/** A matter already counts the most invoices it may take part in. */
export const matterInvoiceLimitRefusal = () =>
  new HandlerError({
    status: 409,
    message: "Matter invoice limit reached",
  });

const parseMatterInvoiceCount = (count: string | undefined) =>
  parseIntegerToken(count ?? panic("Invoice quota aggregate returned no row"), {
    sign: "unsigned",
  }).unwrap("Invoice quota must be a non-negative safe integer");

/** Invoices that count toward a matter's quota (`stella_matter_invoice_count`). */
export const matterInvoiceCount = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace">,
) => {
  const [row] = await tx
    .select({
      count: sql<string>`public.stella_matter_invoice_count(${workspaceId})::text`,
    })
    .from(sql`(SELECT 1) quota`);
  return parseMatterInvoiceCount(row?.count);
};

/**
 * Batch-reads `stella_matter_invoice_count` for multiple matters in one SQL
 * statement, returning a per-matter lookup that preserves sequential parsing
 * and missing-row invariant checks.
 */
export const matterInvoiceCounts = async (
  tx: Transaction,
  workspaceIds: readonly SafeId<"workspace">[],
) => {
  const rows = await tx
    .select({
      id: sql<SafeId<"workspace">>`quota.id`,
      count: sql<string>`public.stella_matter_invoice_count(quota.id)::text`,
    })
    .from(sql`unnest(${typedPgArray(workspaceIds, "uuid")}) AS quota(id)`);

  const counts = new Map(rows.map(({ id, count }) => [id, count] as const));

  return (workspaceId: SafeId<"workspace">) =>
    parseMatterInvoiceCount(counts.get(workspaceId));
};

/**
 * Appends priced lines after the invoice's last position and records them on
 * the invoice's audit trail (ids, sources and amounts, never descriptions,
 * which can quote privileged work). The caller holds the invoice row lock
 * (`lockInvoiceInStatus`), which serializes positions. Drafts come from the
 * builders above, whose amounts are already validated, so pricing them cannot
 * fail.
 *
 * Every line write goes through here, so this owns the matter invoice quota:
 * a client invoice starts counting toward a matter once it has a line there,
 * and a write that makes it count where the matter is already at
 * `LIMITS.invoicesPerWorkspace` is refused. The caller holds the matter lock
 * (`guardRunningTimeEntries` or `withInvoiceMatterLocks`) and rolls back the
 * transaction on a refusal.
 */
export const insertInvoiceLines = async (
  tx: Transaction,
  scope: InvoiceScope,
  drafts: readonly InvoiceLineDraft[],
  audit: {
    recordAuditEvent: AuditRecorder;
    metadata?: Record<string, unknown>;
  },
): Promise<
  Result<
    { id: SafeId<"invoiceLine">; source: InvoiceLineSource }[],
    HandlerError
  >
> => {
  const { recordAuditEvent, metadata } = audit;
  if (drafts.length === 0) {
    return Result.ok([]);
  }
  const invoice = await tx.query.invoices.findFirst({
    where: {
      id: { eq: scope.invoiceId },
      organizationId: { eq: scope.organizationId },
    },
    columns: { documentType: true, workspaceId: true, originalInvoiceId: true },
  });
  if (!invoice) {
    return panic("The locked invoice disappeared before line insertion");
  }
  // A client credit note bills only matters its original invoice bills. Anyone
  // who can see the original is authorized for all of those matters, so they
  // see every related credit note and the credit limit counts all of them.
  // A single-matter credit note shares its original's matter by constraint.
  if (
    invoice.documentType === "credit_note" &&
    invoice.workspaceId === null &&
    invoice.originalInvoiceId !== null
  ) {
    const [originalLine] = await tx
      .select({ id: invoiceLines.id })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.invoiceId, invoice.originalInvoiceId),
          eq(invoiceLines.workspaceId, scope.workspaceId),
        ),
      )
      .limit(1);
    if (originalLine === undefined) {
      return Result.err(creditOutsideOriginalMattersRefusal());
    }
  }
  // A single-matter invoice always counts toward its own matter, and a client
  // invoice with a line in this matter already counts; only a first line can
  // start counting, so only then is the quota read on both sides of the write.
  const countedBefore =
    invoice.workspaceId === null &&
    (
      await tx
        .select({ id: invoiceLines.id })
        .from(invoiceLines)
        .where(
          and(
            eq(invoiceLines.invoiceId, scope.invoiceId),
            eq(invoiceLines.workspaceId, scope.workspaceId),
          ),
        )
        .limit(1)
    ).length === 0
      ? await matterInvoiceCount(tx, scope.workspaceId)
      : null;
  const priced = priceLines(drafts, invoice.documentType);
  if (priced.isErr()) {
    return panic(
      `Validated invoice lines failed pricing: ${priced.error.message}`,
    );
  }
  const [last] = await tx
    .select({ position: max(invoiceLines.position) })
    .from(invoiceLines)
    .where(and(eq(invoiceLines.invoiceId, scope.invoiceId)));
  const start = (last?.position ?? -1) + 1;
  const inserted = await tx
    .insert(invoiceLines)
    .values(
      priced.value.map((line, index) => ({
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        invoiceId: scope.invoiceId,
        position: start + index,
        description: line.description,
        recordedDescription: line.recordedDescription ?? line.description,
        recordedQuantity: line.quantity,
        recordedUnit: line.unit,
        recordedUnitPrice: line.unitPrice,
        recordedNetAmount: line.netAmount,
        quantity: line.quantity,
        unit: line.unit,
        unitPrice: line.unitPrice,
        vatRateBps: line.vatRateBps,
        vatTreatment: line.vatTreatment,
        exemptionReason: line.exemptionReason,
        netAmount: line.netAmount,
        vatAmount: line.vatAmount,
        grossAmount: line.grossAmount,
        source: line.source,
        billingPurpose: line.billingPurpose,
        timeEntryId: line.timeEntryId,
        expenseId: line.expenseId,
        ...creditColumns(line.credit),
      })),
    )
    .returning({
      id: invoiceLines.id,
      source: invoiceLines.source,
      netAmount: invoiceLines.netAmount,
      vatRateBps: invoiceLines.vatRateBps,
    });
  if (countedBefore !== null) {
    // Compare the function's own count, so a credit note already counted
    // through its original is not mistaken for a new participant.
    const countedAfter = await matterInvoiceCount(tx, scope.workspaceId);
    if (
      countedAfter > countedBefore &&
      countedAfter > LIMITS.invoicesPerWorkspace
    ) {
      return Result.err(matterInvoiceLimitRefusal());
    }
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
    resourceId: scope.invoiceId,
    changes: { linesAdded: { old: null, new: inserted } },
    ...(metadata ? { metadata } : {}),
  });
  return Result.ok(inserted.map(({ id, source }) => ({ id, source })));
};

/**
 * Refuses a change that would take an invoice past
 * `LIMITS.invoiceLinesPerInvoice` lines: a detail read returns every line.
 * Call under the invoice row lock and after `lockDraftInvoiceForLines`, so
 * the count includes lines it materialised and matches what the insert sees,
 * and before writing anything else, so a refusal leaves no partial change.
 */
export const checkInvoiceLineCapacity = async (
  tx: Transaction,
  scope: Omit<InvoiceScope, "organizationId">,
  adding: number,
): Promise<Result<void, HandlerError>> => {
  const lineCount = await tx.$count(
    invoiceLines,
    and(eq(invoiceLines.invoiceId, scope.invoiceId)),
  );
  if (lineCount + adding > LIMITS.invoiceLinesPerInvoice) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `An invoice holds at most ${LIMITS.invoiceLinesPerInvoice} lines`,
      }),
    );
  }
  return Result.ok(undefined);
};

/**
 * An invoice holds at most `LIMITS.invoiceLinesPerInvoice` lines, so one read
 * past that bound finds every attached entry a draft can bill; one insert of
 * that many lines (16 bound columns each) stays far below the 65,535-parameter
 * cap.
 *
 * Drafts created before invoice lines existed carry attached time entries and
 * expenses but no lines, and their stored total is the sum of those entries.
 * Totals now come from lines alone, so a line edit on such a draft would
 * silently drop the entries from the total. This gives every attached entry
 * without an unreleased line one at the 0 % VAT its stored total was written
 * with, appended after existing lines: time entries by date then id, then
 * expenses the same way. An entry that already holds an
 * unreleased line (here, or anywhere the partial unique indexes would refuse
 * a second one) is skipped, so a second call writes nothing.
 * Runs in the caller's transaction under the invoice row lock; returns how
 * many lines it wrote. Its lines are audited as backfilled.
 */
const materialiseAttachedEntryLines = async (
  tx: Transaction,
  scope: InvoiceScope,
  recordAuditEvent: AuditRecorder,
): Promise<Result<number, HandlerError>> => {
  const unlinedTimeEntries = async () =>
    await readBounded(
      tx
        .select({
          id: timeEntries.id,
          billedMinutes: timeEntries.billedMinutes,
          rateAtEntry: timeEntries.rateAtEntry,
          narrative: timeEntries.narrative,
          invoiceNarrative: timeEntries.invoiceNarrative,
          noCharge: timeEntries.noCharge,
        })
        .from(timeEntries)
        .where(
          and(
            eq(timeEntries.invoiceId, scope.invoiceId),
            eq(timeEntries.invoiceAttachment, INVOICE_ATTACHMENT.CHARGED),
            eq(timeEntries.workspaceId, scope.workspaceId),
            notExists(
              tx
                .select({ id: invoiceLines.id })
                .from(invoiceLines)
                .where(
                  and(
                    eq(invoiceLines.timeEntryId, timeEntries.id),
                    isNull(invoiceLines.releasedAt),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(timeEntries.dateWorked), asc(timeEntries.id)),
      LIMITS.invoiceLinesPerInvoice,
    );
  const unlinedExpenses = async () =>
    await readBounded(
      tx
        .select({
          id: expenses.id,
          amount: expenses.amount,
          markup: expenses.markup,
          description: expenses.description,
          invoiceDescription: expenses.invoiceDescription,
        })
        .from(expenses)
        .where(
          and(
            eq(expenses.invoiceId, scope.invoiceId),
            eq(expenses.workspaceId, scope.workspaceId),
            notExists(
              tx
                .select({ id: invoiceLines.id })
                .from(invoiceLines)
                .where(
                  and(
                    eq(invoiceLines.expenseId, expenses.id),
                    isNull(invoiceLines.releasedAt),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(expenses.dateIncurred), asc(expenses.id)),
      LIMITS.invoiceLinesPerInvoice,
    );

  const [unlinedEntryRead, unlinedExpenseRead] = await Promise.all([
    unlinedTimeEntries(),
    unlinedExpenses(),
  ]);
  if (
    unlinedEntryRead.type === "overflow" ||
    unlinedExpenseRead.type === "overflow"
  ) {
    return panic(
      `Invoice ${scope.invoiceId} has more attached entries than an invoice holds lines`,
    );
  }
  const unlinedEntries = unlinedEntryRead.rows;
  const unlinedExpenseRows = unlinedExpenseRead.rows;
  const missing = unlinedEntries.length + unlinedExpenseRows.length;
  if (missing > LIMITS.invoiceLinesPerInvoice) {
    return panic(
      `Invoice ${scope.invoiceId} has more attached entries than an invoice holds lines`,
    );
  }
  const inserted = await insertInvoiceLines(
    tx,
    scope,
    [
      ...unlinedEntries.map((entry) =>
        timeEntryLineDraft(entry, LEGACY_INVOICE_LINE_VAT),
      ),
      ...unlinedExpenseRows.map((expense) =>
        expenseLineDraft(expense, LEGACY_INVOICE_LINE_VAT),
      ),
    ],
    { recordAuditEvent, metadata: { materialisedFromAttachedEntries: true } },
  );
  return inserted.isErr() ? Result.err(inserted.error) : Result.ok(missing);
};

/**
 * Locks a never-issued draft before its lines change and backfills lines for
 * entries attached before lines existed (`materialiseAttachedEntryLines`), so
 * the edit and the `recalculateInvoiceTotals` after it see every billed
 * entry. Backfilled lines are totalled at once, so the invoice stays
 * consistent before the requested change. Every handler
 * that changes a draft's lines locks through here; returns an empty success when
 * the invoice is missing or not a draft.
 *
 * Reads do not call this: a read never writes, so a legacy draft lists no
 * lines for its attached entries until its first line edit materialises
 * them, and its read totals count those entries in memory
 * (`readInvoiceTotals`).
 */
export const lockDraftInvoiceForLines = async (
  tx: Transaction,
  { matterLocks, ...scope }: InvoiceScope & { matterLocks: InvoiceMatterLocks },
  recordAuditEvent: AuditRecorder,
) => {
  const invoice = await lockInvoiceInStatus(tx, {
    invoiceId: scope.invoiceId,
    workspaceId: scope.workspaceId,
    status: INVOICE_STATUS.DRAFT,
    matterLocks,
  });
  if (invoice) {
    const refusal = invoiceContentMutationRefusal(invoice);
    if (refusal) {
      return Result.err(refusal);
    }
  }
  const materialised = invoice
    ? await materialiseAttachedEntryLines(tx, scope, recordAuditEvent)
    : Result.ok(0);
  if (materialised.isErr()) {
    return Result.err(materialised.error);
  }
  if (materialised.value > 0) {
    const totals = await recalculateInvoiceTotals(tx, scope, recordAuditEvent);
    if (totals.isErr()) {
      return Result.err(totals.error);
    }
  }
  return Result.ok(invoice);
};

type InvoiceEntryChangeLockOptions = InvoiceScope & {
  matterLocks: InvoiceMatterLocks;
  recordAuditEvent: AuditRecorder;
  conflictMessage: string;
};

export const requireDraftInvoiceForEntryChanges = async (
  tx: Transaction,
  {
    recordAuditEvent,
    conflictMessage,
    ...scope
  }: InvoiceEntryChangeLockOptions,
) => {
  const result = await lockDraftInvoiceForLines(tx, scope, recordAuditEvent);
  if (result.isErr()) {
    return Result.err(result.error);
  }
  if (!result.value) {
    return Result.err(
      new HandlerError({ status: 409, message: conflictMessage }),
    );
  }
  return Result.ok(result.value);
};

type InvoiceAmountsSource = {
  lines: readonly LineAmountInput[];
  documentType: InvoiceDocumentType;
  advanceDeductions: readonly DeductionAmountRow[];
};

const calculateInvoiceAmounts = ({
  lines,
  documentType,
  advanceDeductions,
}: InvoiceAmountsSource) => {
  const calculated = calculateDocumentTotals({
    documentType,
    lines: lines.map(toLineInput),
    advanceDeductions: advanceDeductions.map(deductionAmountsOf),
  });
  if (calculated.isErr()) {
    return panic(
      "Stored invoice amounts violate their validated contract",
      calculated.error,
    );
  }
  return calculated.value;
};

type InvoiceForReadTotals = {
  documentType: InvoiceDocumentType;
  /** Paid advances a final invoice deducts (`invoice-advance-deductions`). */
  advanceDeductions: readonly DeductionAmountRow[];
  /** NULL marks totals written before invoice lines existed. */
  netAmount: CentsAmount | null;
  totalAmount: CentsAmount;
  lines: readonly (LineAmountInput &
    Partial<Pick<LineVat, "exemptionReason">> & {
      timeEntryId: SafeId<"timeEntry"> | null;
      expenseId: SafeId<"expense"> | null;
      releasedAt: Date | null;
    })[];
  timeEntries: readonly (TimeEntryForLine &
    Pick<typeof timeEntries.$inferSelect, "invoiceAttachment">)[];
  expenses: readonly ExpenseForLine[];
};

type LineQuantity = {
  quantity: string;
  unit: string | null;
  unitPrice: CentsAmount;
};

/** The entry a line bills, kept so a document read can say where it came from. */
type LineOrigin = {
  timeEntryId?: SafeId<"timeEntry"> | null;
  expenseId?: SafeId<"expense"> | null;
};

type InvoiceSourceLine = LineAmountInput &
  Partial<Pick<LineVat, "exemptionReason">> &
  Partial<LineQuantity> &
  LineOrigin;

/**
 * The lines an invoice read counts. An invoice with stored totals (`netAmount`
 * set) has exactly its stored lines. One from before invoice lines
 * (`netAmount` NULL) also has, in memory, the line each attached entry without
 * one would get (the drafts `materialiseAttachedEntryLines` writes on the next
 * line edit); a voided one of those has released its entries, so its stored
 * total stands as one net line at 0 % VAT, which is how totals were written
 * before lines. That line alone carries no quantity or unit price.
 */
export const readInvoiceSourceLines = (
  invoice: InvoiceForReadTotals,
): InvoiceSourceLine[] => {
  if (invoice.netAmount !== null) {
    return [...invoice.lines];
  }
  const linedTimeEntries = new Set<string>();
  const linedExpenses = new Set<string>();
  for (const line of invoice.lines) {
    if (line.releasedAt !== null) {
      continue;
    }
    if (line.timeEntryId !== null) {
      linedTimeEntries.add(line.timeEntryId);
    }
    if (line.expenseId !== null) {
      linedExpenses.add(line.expenseId);
    }
  }
  const lines: InvoiceSourceLine[] = [
    ...invoice.lines,
    ...invoice.timeEntries
      .filter(
        (entry) =>
          entry.invoiceAttachment === INVOICE_ATTACHMENT.CHARGED &&
          !linedTimeEntries.has(entry.id),
      )
      .map((entry) => timeEntryLineDraft(entry, LEGACY_INVOICE_LINE_VAT)),
    ...invoice.expenses
      .filter((expense) => !linedExpenses.has(expense.id))
      .map((expense) => expenseLineDraft(expense, LEGACY_INVOICE_LINE_VAT)),
  ];
  if (lines.length === 0 && invoice.totalAmount !== 0) {
    lines.push({
      description: "-",
      netAmount: invoice.totalAmount,
      ...LEGACY_INVOICE_LINE_VAT,
    });
  }
  return lines;
};

/** Totals for an invoice read, which never writes. */
const readInvoiceAmounts = (invoice: InvoiceForReadTotals) =>
  calculateInvoiceAmounts({
    lines: readInvoiceSourceLines(invoice),
    documentType: invoice.documentType,
    advanceDeductions: invoice.advanceDeductions,
  });

type InvoiceForDocumentLines = Omit<InvoiceForReadTotals, "lines"> & {
  lines: readonly (InvoiceForReadTotals["lines"][number] & LineQuantity)[];
};

/**
 * The lines an invoice document prints, each with its calculated amounts and
 * the quantity, unit and unit price it was billed at, plus the totals over
 * them. The unit price carries the document's sign, so quantity times unit
 * price has the sign of the line's net amount on a credit note too.
 */
export const readInvoiceDocumentLines = (invoice: InvoiceForDocumentLines) => {
  const source = readInvoiceSourceLines(invoice);
  const sign = invoice.documentType === "credit_note" ? -1 : 1;
  const { lines, totals } = calculateInvoiceAmounts({
    lines: source,
    documentType: invoice.documentType,
    advanceDeductions: invoice.advanceDeductions,
  });
  return {
    lines: lines.map((line, index) => {
      const billed =
        source[index] ?? panic("A calculated line has no source line");
      return {
        ...line,
        quantity: billed.quantity ?? null,
        unit: billed.unit ?? null,
        unitPrice:
          billed.unitPrice === undefined
            ? null
            : cents(sign * Math.abs(billed.unitPrice) || 0),
        timeEntryId: billed.timeEntryId ?? null,
        expenseId: billed.expenseId ?? null,
        exemptionReason: billed.exemptionReason ?? null,
      };
    }),
    totals,
  };
};

export const readInvoiceTotals = (invoice: InvoiceForReadTotals) =>
  readInvoiceAmounts(invoice).totals;

type StoredLineInput = LineAmountInput &
  Pick<typeof invoiceLines.$inferSelect, "id" | "position" | "workspaceId">;

/**
 * The line a refused credit note names an amount for: the one the request
 * changed, or the last. Lines of several matters are stored matter by matter,
 * so their last is not the last the request stated, and none is named.
 */
export const limitedLine = (
  stored: readonly StoredLineInput[],
  changedLineId: SafeId<"invoiceLine"> | undefined,
) => {
  const ordered = stored.toSorted((a, b) => a.position - b.position);
  const lines = ordered.map(toLineInput);
  const changedIndex = ordered.findIndex(({ id }) => id === changedLineId);
  if (changedIndex !== -1) {
    return { lines, index: changedIndex, line: "changed" } as const;
  }
  return new Set(ordered.map((line) => line.workspaceId)).size === 1
    ? ({ lines, index: lines.length - 1, line: "last" } as const)
    : undefined;
};

/**
 * Recomputes the invoice's stored totals from all of its lines (a voided
 * invoice keeps its released lines, and its document keeps their totals).
 * It records the stored amounts that changed on the invoice's audit trail, so
 * callers record only what they changed themselves. Call inside the
 * transaction that changed the lines, after locking the invoice. Credit-note
 * limits are checked before totals are written; callers roll back any refusal.
 */
export const recalculateInvoiceTotals = async (
  tx: Transaction,
  scope: Omit<InvoiceScope, "organizationId"> & {
    lineChange?: "changed" | "unchanged";
    /** The one line the request changed, which a refusal is then about. */
    changedLineId?: SafeId<"invoiceLine">;
  },
  recordAuditEvent: AuditRecorder,
): Promise<Result<InvoiceTotals, HandlerError>> => {
  const invoiceScope = and(
    eq(invoices.id, scope.invoiceId),
    invoiceInMatter(invoices, scope.workspaceId),
  );
  const [stored] = await tx
    .select({
      billingMode: invoices.billingMode,
      documentType: invoices.documentType,
      flatFeeAmount: invoices.flatFeeAmount,
      originalInvoiceId: invoices.originalInvoiceId,
      currency: invoices.currency,
      netAmount: invoices.netAmount,
      vatAmount: invoices.vatAmount,
      totalAmount: invoices.totalAmount,
    })
    .from(invoices)
    .where(invoiceScope);
  if (!stored) {
    // Removing the final client-invoice line revokes ordinary member RLS
    // access. Refuse the enclosing transaction before cap reads or writes.
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Removing these lines would make the invoice inaccessible",
        hint: "Ask an organization owner or administrator to remove the final line.",
      }),
    );
  }
  const matterRead = await readBounded(
    tx
      .selectDistinct({ workspaceId: invoiceLines.workspaceId })
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, scope.invoiceId)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (matterRead.type === "overflow") {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Invoice line selection exceeds the invoice limit",
      }),
    );
  }
  const matterRows = matterRead.rows;
  const matterIds = [
    ...new Set([
      scope.workspaceId,
      ...matterRows.map((line) => line.workspaceId),
    ]),
  ].toSorted();
  for (const workspaceId of matterIds) {
    // db-await-in-loop: each included matter has its own billing cap; caller holds ordered matter locks
    const billing = await checkInvoiceBillingArrangement(tx, {
      invoiceId: scope.invoiceId,
      workspaceId,
      invoiceSnapshot: stored,
    });
    if (billing.isErr()) {
      return Result.err(billing.error);
    }
  }
  const lines = await tx
    .select({
      id: invoiceLines.id,
      position: invoiceLines.position,
      workspaceId: invoiceLines.workspaceId,
      description: invoiceLines.description,
      netAmount: invoiceLines.netAmount,
      vatRateBps: invoiceLines.vatRateBps,
      vatTreatment: invoiceLines.vatTreatment,
    })
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceId, scope.invoiceId));
  const lineInputs = lines.map(toLineInput);
  const deductionRead = await readBounded(
    tx
      .select({
        vatRateBps: invoiceAdvanceDeductions.vatRateBps,
        vatTreatment: invoiceAdvanceDeductions.vatTreatment,
        netAmount: invoiceAdvanceDeductions.netAmount,
        vatAmount: invoiceAdvanceDeductions.vatAmount,
        grossAmount: invoiceAdvanceDeductions.grossAmount,
      })
      .from(invoiceAdvanceDeductions)
      .where(eq(invoiceAdvanceDeductions.invoiceId, scope.invoiceId)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (deductionRead.type === "overflow") {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "advance_deduction_refused",
        message: "Invoice advance deductions exceed the invoice limit",
        hint: "Deduct fewer advances on this invoice.",
      }),
    );
  }
  const deductions = deductionRead.rows;
  // Lines can change under a deduction; one that no longer fits its rate's
  // lines is refused here rather than stored as a negative bucket.
  const calculated = calculateDocumentTotals({
    documentType: stored.documentType,
    lines: lineInputs,
    advanceDeductions: deductions.map(deductionAmountsOf),
  });
  if (calculated.isErr()) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "advance_deduction_refused",
        message: calculated.error.message,
        hint: "Change the invoice lines or the advance deductions so each deduction fits the lines at its VAT rate.",
      }),
    );
  }
  const { totals } = calculated.value;
  const valid = await validateInvoiceDocument(tx, {
    invoiceId: scope.invoiceId,
    workspaceId: scope.workspaceId,
    documentType: stored.documentType,
    originalInvoiceId: stored.originalInvoiceId,
    currency: stored.currency,
    totalAmount: totals.grossAmountMinor,
    limited: limitedLine(lines, scope.changedLineId),
  });
  if (valid.isErr()) {
    return Result.err(valid.error);
  }
  const next = {
    netAmount: totals.netAmountMinor,
    vatAmount: totals.vatAmountMinor,
    totalAmount: totals.grossAmountMinor,
  };
  const changeEntries = new Map<string, { old: unknown; new: unknown }>();
  for (const field of ["netAmount", "vatAmount", "totalAmount"] as const) {
    const old = stored[field] ?? null;
    if (old !== next[field]) {
      changeEntries.set(field, { old, new: next[field] });
    }
  }
  // Replays still validate the whole draft and repair stale totals. Keep the
  // invoice edit time when neither the line nor its aggregate changed.
  if (scope.lineChange === "unchanged" && changeEntries.size === 0) {
    return Result.ok(totals);
  }
  await tx.update(invoices).set(next).where(invoiceScope);
  const changes: FieldDiffs = Object.fromEntries(changeEntries);
  if (changeEntries.size > 0) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
      resourceId: scope.invoiceId,
      changes,
    });
  }
  await recordBillingCapCrossings(tx, {
    workspaceId: scope.workspaceId,
    recordAuditEvent,
  });
  return Result.ok(totals);
};

/** Columns an invoice detail read returns for each line. */
export const INVOICE_LINE_COLUMNS = {
  workspaceId: true,
  id: true,
  position: true,
  recordedDescription: true,
  recordedQuantity: true,
  recordedUnit: true,
  recordedUnitPrice: true,
  recordedNetAmount: true,
  description: true,
  quantity: true,
  unit: true,
  unitPrice: true,
  vatRateBps: true,
  vatTreatment: true,
  exemptionReason: true,
  netAmount: true,
  vatAmount: true,
  grossAmount: true,
  source: true,
  billingPurpose: true,
  timeEntryId: true,
  expenseId: true,
  releasedAt: true,
} as const;

// Organization and parent identifiers come from the scoped invoice detail;
// timestamps belong to audit bookkeeping, not the document line.
const INVOICE_LINE_OMITTED_COLUMNS = [
  "organizationId",
  "invoiceId",
  // The credit link is read where it is shown: the invoice detail.
  "creditedLineId",
  // Internal reservation for amount credits. Only full credits release work.
  "amountCreditedLineId",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof typeof invoiceLines.$inferSelect)[];
type MissingInvoiceLineColumn = UnprojectedColumns<
  typeof invoiceLines.$inferSelect,
  typeof INVOICE_LINE_COLUMNS,
  (typeof INVOICE_LINE_OMITTED_COLUMNS)[number]
>;
type ExtraInvoiceLineColumn = UnbackedProjectionKeys<
  typeof invoiceLines.$inferSelect,
  typeof INVOICE_LINE_COLUMNS,
  (typeof INVOICE_LINE_OMITTED_COLUMNS)[number]
>;
true satisfies MissingInvoiceLineColumn extends never ? true : never;
true satisfies ExtraInvoiceLineColumn extends never ? true : never;
