import { panic, Result } from "better-result";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import {
  type AdvanceDeductionAmounts,
  allocateAdvanceDeduction,
} from "@stll/invoicing";
import { currencyMinorUnitDigits, toMajorUnits } from "@stll/money";

import {
  INVOICE_STATUS,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoicePayments,
  invoices,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  minorUnitAmountSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { lockDeductedAdvances } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { cents } from "@/api/lib/money";

/**
 * The owner of advance deductions: a draft final invoice takes paid advances
 * of the same seller, client, matter and currency off what it asks for. The
 * rows are content of the final invoice; `stella_invoice_advance_deduction_guard`
 * enforces the same rules in the database for every writer, so these checks
 * exist to refuse with a next step before the guard would.
 */

/** At most this many advances on one final invoice. */
const ADVANCE_DEDUCTIONS_PER_INVOICE = 20;

/** Advances a draft lists as deductible; past this it reports `overflow`. */
const DEDUCTIBLE_ADVANCES_LISTED = 50;

/** Invoices an advance read lists as deducting it; past this it reports `overflow`. */
const DEDUCTION_USES_LISTED = 50;

const ISSUED_STATUSES = [
  INVOICE_STATUS.FINALIZED,
  INVOICE_STATUS.SENT,
  INVOICE_STATUS.PAID,
] as const;

export const advanceDeductionsInputSchema = v.pipe(
  v.array(
    v.strictObject({
      advanceInvoiceId: resourceIdSchema("invoice"),
      /** Gross amount to deduct, in the invoice currency's minor units. */
      amount: minorUnitAmountSchema(1),
    }),
  ),
  v.maxLength(ADVANCE_DEDUCTIONS_PER_INVOICE),
);

type AdvanceDeductionRequest = v.InferOutput<
  typeof advanceDeductionsInputSchema
>[number];

/** The columns every deduction read returns. */
export const ADVANCE_DEDUCTION_COLUMNS = {
  id: true,
  advanceInvoiceId: true,
  advanceNumber: true,
  advanceIssueDate: true,
  vatRateBps: true,
  vatTreatment: true,
  netAmount: true,
  vatAmount: true,
  grossAmount: true,
} as const;

export const ADVANCE_DEDUCTION_ORDER = {
  advanceIssueDate: "asc",
  advanceNumber: "asc",
  id: "asc",
} as const;

type StoredDeduction = Pick<
  typeof invoiceAdvanceDeductions.$inferSelect,
  keyof typeof ADVANCE_DEDUCTION_COLUMNS
>;

export type DeductionAmountRow = Pick<
  StoredDeduction,
  "vatRateBps" | "vatTreatment" | "netAmount" | "vatAmount" | "grossAmount"
>;

/** A stored row as the document arithmetic takes it. */
export const deductionAmountsOf = (
  row: DeductionAmountRow,
): AdvanceDeductionAmounts => ({
  vatRateBps: row.vatRateBps,
  vatTreatment: row.vatTreatment,
  netAmountMinor: row.netAmount,
  vatAmountMinor: row.vatAmount,
  grossAmountMinor: row.grossAmount,
});

/** One deducted advance as a detail read shows it, its buckets summed. */
export const advanceDeductionViews = (rows: readonly StoredDeduction[]) => {
  const byAdvance = new Map<
    SafeId<"invoice">,
    {
      advanceInvoiceId: SafeId<"invoice">;
      advanceNumber: string;
      advanceIssueDate: string;
      amount: number;
      buckets: AdvanceDeductionAmounts[];
    }
  >();
  for (const row of rows) {
    const view = byAdvance.get(row.advanceInvoiceId) ?? {
      advanceInvoiceId: row.advanceInvoiceId,
      advanceNumber: row.advanceNumber,
      advanceIssueDate: row.advanceIssueDate,
      amount: 0,
      buckets: [],
    };
    view.amount += row.grossAmount;
    view.buckets.push(deductionAmountsOf(row));
    byAdvance.set(row.advanceInvoiceId, view);
  }
  return [...byAdvance.values()].map((view) => ({
    ...view,
    amount: cents(view.amount),
  }));
};

const refused = (message: string, hint?: string) =>
  Result.err(
    new HandlerError({
      status: 422,
      code: "advance_deduction_refused",
      message,
      ...(hint === undefined ? {} : { hint }),
    }),
  );

const majorAmountText = (amount: number, currency: string) =>
  `${toMajorUnits({ amountCents: amount, currency }).toFixed(
    currencyMinorUnitDigits(currency),
  )} ${currency}`;

/** Non-voided payments of each advance. */
const paidAmounts = async (
  tx: Transaction,
  advanceIds: readonly SafeId<"invoice">[],
) => {
  const rows = await tx
    .select({
      invoiceId: invoicePayments.invoiceId,
      amount:
        sql<number>`coalesce(sum(${invoicePayments.amount}), 0)::bigint`.mapWith(
          Number,
        ),
    })
    .from(invoicePayments)
    .where(
      and(
        inArray(invoicePayments.invoiceId, [...advanceIds]),
        isNull(invoicePayments.voidedAt),
      ),
    )
    .groupBy(invoicePayments.invoiceId);
  return new Map(rows.map((row) => [row.invoiceId, row.amount]));
};

/** One empty bucket list per requested advance, so a read never misses one. */
const bucketsPerAdvance = (advanceIds: readonly SafeId<"invoice">[]) =>
  new Map<SafeId<"invoice">, AdvanceDeductionAmounts[]>(
    advanceIds.map((id) => [id, []]),
  );

const bucketsOf = (
  byAdvance: ReadonlyMap<SafeId<"invoice">, AdvanceDeductionAmounts[]>,
  advanceId: SafeId<"invoice">,
) =>
  byAdvance.get(advanceId) ??
  panic("Advance buckets were read for an advance that was not requested");

/** Buckets live invoices other than `exceptInvoiceId` deduct from each advance. */
const deductedElsewhere = async (
  tx: Transaction,
  {
    advanceIds,
    exceptInvoiceId,
  }: {
    advanceIds: readonly SafeId<"invoice">[];
    exceptInvoiceId: SafeId<"invoice"> | null;
  },
) => {
  const rows = await tx
    .select({
      advanceInvoiceId: invoiceAdvanceDeductions.advanceInvoiceId,
      vatRateBps: invoiceAdvanceDeductions.vatRateBps,
      vatTreatment: invoiceAdvanceDeductions.vatTreatment,
      netAmount: invoiceAdvanceDeductions.netAmount,
      vatAmount: invoiceAdvanceDeductions.vatAmount,
      grossAmount: invoiceAdvanceDeductions.grossAmount,
    })
    .from(invoiceAdvanceDeductions)
    .innerJoin(invoices, eq(invoices.id, invoiceAdvanceDeductions.invoiceId))
    .where(
      and(
        inArray(invoiceAdvanceDeductions.advanceInvoiceId, [...advanceIds]),
        ne(invoices.status, INVOICE_STATUS.VOID),
        exceptInvoiceId === null
          ? undefined
          : ne(invoiceAdvanceDeductions.invoiceId, exceptInvoiceId),
      ),
    );
  const byAdvance = bucketsPerAdvance(advanceIds);
  for (const row of rows) {
    bucketsOf(byAdvance, row.advanceInvoiceId).push(deductionAmountsOf(row));
  }
  return byAdvance;
};

const grossOf = (rows: readonly AdvanceDeductionAmounts[]) =>
  rows.reduce((sum, row) => sum + row.grossAmountMinor, 0);

/** Each advance's VAT breakdown, from its stored lines. */
const advanceBreakdowns = async (
  tx: Transaction,
  advanceIds: readonly SafeId<"invoice">[],
) => {
  const rows = await tx
    .select({
      invoiceId: invoiceLines.invoiceId,
      vatRateBps: invoiceLines.vatRateBps,
      vatTreatment: invoiceLines.vatTreatment,
      netAmount: sql<number>`sum(${invoiceLines.netAmount})::bigint`.mapWith(
        Number,
      ),
      vatAmount: sql<number>`sum(${invoiceLines.vatAmount})::bigint`.mapWith(
        Number,
      ),
      grossAmount:
        sql<number>`sum(${invoiceLines.grossAmount})::bigint`.mapWith(Number),
    })
    .from(invoiceLines)
    .where(inArray(invoiceLines.invoiceId, [...advanceIds]))
    .groupBy(
      invoiceLines.invoiceId,
      invoiceLines.vatTreatment,
      invoiceLines.vatRateBps,
    )
    .orderBy(
      asc(invoiceLines.invoiceId),
      asc(invoiceLines.vatTreatment),
      asc(invoiceLines.vatRateBps),
    )
    .limit(advanceIds.length * LIMITS.invoiceLinesPerInvoice);
  const byAdvance = bucketsPerAdvance(advanceIds);
  for (const row of rows) {
    bucketsOf(byAdvance, row.invoiceId).push({
      vatRateBps: row.vatRateBps,
      vatTreatment: row.vatTreatment,
      netAmountMinor: cents(row.netAmount),
      vatAmountMinor: cents(row.vatAmount),
      grossAmountMinor: cents(row.grossAmount),
    });
  }
  return byAdvance;
};

/** Advances with a live credit note against them. */
const creditedAdvances = async (
  tx: Transaction,
  advanceIds: readonly SafeId<"invoice">[],
) => {
  const rows = await tx
    .select({ originalInvoiceId: invoices.originalInvoiceId })
    .from(invoices)
    .where(
      and(
        inArray(invoices.originalInvoiceId, [...advanceIds]),
        eq(invoices.documentType, "credit_note"),
        ne(invoices.status, INVOICE_STATUS.VOID),
      ),
    );
  return new Set(rows.map((row) => row.originalInvoiceId));
};

type FinalInvoice = Pick<
  typeof invoices.$inferSelect,
  | "id"
  | "organizationId"
  | "documentType"
  | "status"
  | "finalizedAt"
  | "currency"
  | "sellerProfileId"
  | "clientId"
  | "workspaceId"
>;

const readFinalInvoice = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
): Promise<FinalInvoice | undefined> =>
  (
    await tx
      .select({
        id: invoices.id,
        organizationId: invoices.organizationId,
        documentType: invoices.documentType,
        status: invoices.status,
        finalizedAt: invoices.finalizedAt,
        currency: invoices.currency,
        sellerProfileId: invoices.sellerProfileId,
        clientId: invoices.clientId,
        workspaceId: invoices.workspaceId,
      })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1)
  ).at(0);

type ClearedDeductions = readonly (DeductionAmountRow & {
  advanceInvoiceId: SafeId<"invoice">;
})[];

/**
 * Removes a draft's deductions ahead of a replacement, before the invoice
 * row changes, so a new seller or currency is checked only against the
 * deductions that replace them.
 */
const clearAdvanceDeductions = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
): Promise<ClearedDeductions> =>
  // audit: skip - insertAdvanceDeductions records the replaced and new deductions together
  await tx
    .delete(invoiceAdvanceDeductions)
    .where(eq(invoiceAdvanceDeductions.invoiceId, invoiceId))
    .returning({
      advanceInvoiceId: invoiceAdvanceDeductions.advanceInvoiceId,
      vatRateBps: invoiceAdvanceDeductions.vatRateBps,
      vatTreatment: invoiceAdvanceDeductions.vatTreatment,
      netAmount: invoiceAdvanceDeductions.netAmount,
      vatAmount: invoiceAdvanceDeductions.vatAmount,
      grossAmount: invoiceAdvanceDeductions.grossAmount,
    });

type InsertAdvanceDeductionsOptions = {
  invoiceId: SafeId<"invoice">;
  /** The URL matter the caller holds the final invoice's lock through. */
  workspaceId: SafeId<"workspace">;
  deductions: readonly AdvanceDeductionRequest[];
  /** What `clearAdvanceDeductions` removed, for the audit trail. */
  previous: ClearedDeductions;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/**
 * What the checks read about the advances `lockDeductedAdvances` locked: the
 * rows are held until commit, so these values are the ones the deduction is
 * written against.
 */
const readLockedAdvances = async (
  tx: Transaction,
  locked: readonly { id: SafeId<"invoice"> }[],
) =>
  locked.length === 0
    ? []
    : await tx
        .select({
          id: invoices.id,
          status: invoices.status,
          documentType: invoices.documentType,
          currency: invoices.currency,
          sellerProfileId: invoices.sellerProfileId,
          clientId: invoices.clientId,
          workspaceId: invoices.workspaceId,
          invoiceNumber: invoices.invoiceNumber,
          invoiceDate: invoices.invoiceDate,
        })
        .from(invoices)
        .where(
          inArray(
            invoices.id,
            locked.map(({ id }) => id),
          ),
        )
        .orderBy(asc(invoices.id))
        .limit(locked.length);

type LockedAdvance = Awaited<ReturnType<typeof readLockedAdvances>>[number];

/** What the deduction checks read about each locked advance. */
const readAdvanceLedgers = async (
  tx: Transaction,
  {
    advanceIds,
    invoiceId,
    workspaceId,
  }: {
    advanceIds: readonly SafeId<"invoice">[];
    invoiceId: SafeId<"invoice">;
    workspaceId: SafeId<"workspace">;
  },
) => ({
  advances: new Map(
    (
      await readLockedAdvances(
        tx,
        await lockDeductedAdvances(tx, {
          advanceInvoiceIds: advanceIds,
          workspaceId,
        }),
      )
    ).map((advance) => [advance.id, advance]),
  ),
  credited: await creditedAdvances(tx, advanceIds),
  paid: await paidAmounts(tx, advanceIds),
  elsewhere: await deductedElsewhere(tx, {
    advanceIds,
    exceptInvoiceId: invoiceId,
  }),
  breakdowns: await advanceBreakdowns(tx, advanceIds),
});

type AdvanceLedgers = Awaited<ReturnType<typeof readAdvanceLedgers>>;

/** Why this advance cannot be deducted on this final invoice, if it cannot. */
const advanceRefusal = (
  advance: LockedAdvance,
  {
    final,
    credited,
  }: { final: FinalInvoice; credited: AdvanceLedgers["credited"] },
) => {
  const name = advance.invoiceNumber ?? advance.id;
  if (
    advance.documentType !== "advance" ||
    !ISSUED_STATUSES.some((status) => status === advance.status)
  ) {
    return refused(
      `Invoice ${name} is not an issued advance invoice`,
      "Only a finalized, sent or paid advance invoice can be deducted.",
    );
  }
  if (
    advance.sellerProfileId !== final.sellerProfileId ||
    advance.clientId !== final.clientId ||
    advance.workspaceId !== final.workspaceId ||
    advance.currency !== final.currency
  ) {
    return refused(
      `Advance ${name} has another seller, client, matter or currency than this invoice`,
      "Deduct only advances issued by the same seller to the same client, for the same matter, in the invoice's currency.",
    );
  }
  return credited.has(advance.id)
    ? refused(`Advance ${name} has a credit note and cannot be deducted`)
    : null;
};

type DeductionRowsOptions = {
  final: FinalInvoice;
  deduction: AdvanceDeductionRequest;
  ledgers: AdvanceLedgers;
  now: Date;
};

/** The rows one requested deduction stores, one per VAT bucket of its advance. */
const deductionRows = ({
  final,
  deduction,
  ledgers,
  now,
}: DeductionRowsOptions): Result<
  (typeof invoiceAdvanceDeductions.$inferInsert)[],
  HandlerError
> => {
  const advance = ledgers.advances.get(deduction.advanceInvoiceId);
  if (advance === undefined) {
    return refused(
      "Advance invoice not found in this matter",
      "List the deductible advances on the draft (invoices.get deductibleAdvances) and use one of their ids.",
    );
  }
  const refusal = advanceRefusal(advance, {
    final,
    credited: ledgers.credited,
  });
  if (refusal !== null) {
    return refusal;
  }
  const advanceNumber =
    advance.invoiceNumber ?? panic("An issued advance has no number");
  const available =
    (ledgers.paid.get(advance.id) ?? 0) -
    grossOf(bucketsOf(ledgers.elsewhere, advance.id));
  if (deduction.amount > available) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "advance_deduction_refused",
        message: `The deduction is more than advance ${advanceNumber} has paid and not yet deducted`,
        hint: `${majorAmountText(Math.max(available, 0), final.currency)} of advance ${advanceNumber} can be deducted; record its payment first or deduct that amount or less.`,
      }),
    );
  }
  const allocated = allocateAdvanceDeduction({
    advance: bucketsOf(ledgers.breakdowns, advance.id),
    alreadyDeducted: bucketsOf(ledgers.elsewhere, advance.id),
    amountMinor: cents(deduction.amount),
  });
  if (allocated.isErr()) {
    return refused(`Advance ${advanceNumber}: ${allocated.error.message}`);
  }
  return Result.ok(
    allocated.value.map((part) => ({
      organizationId: final.organizationId,
      invoiceId: final.id,
      advanceInvoiceId: advance.id,
      advanceNumber,
      advanceIssueDate: advance.invoiceDate,
      vatRateBps: part.vatRateBps,
      vatTreatment: part.vatTreatment,
      netAmount: part.netAmountMinor,
      vatAmount: part.vatAmountMinor,
      grossAmount: part.grossAmountMinor,
      createdAt: now,
    })),
  );
};

/**
 * Every deducted bucket, in a fixed order, as the audit trail records it: a
 * replacement that moves an amount between an advance's VAT buckets changes
 * it even when the gross per advance stays the same.
 */
const deductionSummary = (
  entries: readonly (DeductionAmountRow & { advanceInvoiceId: string })[],
) =>
  entries
    .map((entry) => ({
      advanceInvoiceId: entry.advanceInvoiceId,
      vatTreatment: entry.vatTreatment,
      vatRateBps: entry.vatRateBps,
      netAmount: entry.netAmount,
      vatAmount: entry.vatAmount,
      amount: entry.grossAmount,
    }))
    .toSorted(
      (left, right) =>
        compareCodeUnit(left.advanceInvoiceId, right.advanceInvoiceId) ||
        compareCodeUnit(left.vatTreatment, right.vatTreatment) ||
        left.vatRateBps - right.vatRateBps,
    );

/**
 * Writes a draft final invoice's deductions after `clearAdvanceDeductions`.
 * The caller holds the final invoice's lock (`lockInvoiceInStatus`) on a
 * draft that was never issued, and recalculates its totals afterwards, which
 * refuses a deduction larger than the invoice's own lines at that VAT rate.
 */
const insertAdvanceDeductions = async (
  tx: Transaction,
  {
    invoiceId,
    workspaceId,
    deductions,
    previous,
    now,
    recordAuditEvent,
  }: InsertAdvanceDeductionsOptions,
): Promise<Result<void, HandlerError>> => {
  const rows: (typeof invoiceAdvanceDeductions.$inferInsert)[] = [];
  if (deductions.length > 0) {
    const final =
      (await readFinalInvoice(tx, invoiceId)) ??
      panic("The locked final invoice is not readable");
    if (final.documentType !== "invoice") {
      return refused("Only a final invoice can deduct paid advances");
    }
    if (final.sellerProfileId === null) {
      return refused(
        "Choose the invoice's seller profile before deducting advances",
        "Set sellerProfileId on the invoice, then deduct the advances it issued.",
      );
    }
    const advanceIds = [
      ...new Set(deductions.map((deduction) => deduction.advanceInvoiceId)),
    ].toSorted();
    if (advanceIds.length !== deductions.length) {
      return refused("Each advance appears at most once in advanceDeductions");
    }
    const ledgers = await readAdvanceLedgers(tx, {
      advanceIds,
      invoiceId,
      workspaceId,
    });
    for (const deduction of deductions) {
      const parts = deductionRows({ final, deduction, ledgers, now });
      if (parts.isErr()) {
        return Result.err(parts.error);
      }
      pushEach(rows, parts.value);
    }
    // Each advance stores one row per VAT bucket; the totals read is
    // bounded by the same limit, so refuse here rather than after writing.
    if (rows.length > LIMITS.invoiceLinesPerInvoice) {
      return refused(
        "Invoice advance deductions exceed the invoice limit",
        `Deduct fewer advances: an invoice holds at most ${LIMITS.invoiceLinesPerInvoice} deduction rows, one per VAT rate of each advance.`,
      );
    }
    await tx.insert(invoiceAdvanceDeductions).values(rows);
  }
  const before = deductionSummary(previous);
  const after = deductionSummary(rows);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
      resourceId: invoiceId,
      changes: { advanceDeductions: { old: before, new: after } },
    });
  }
  return Result.ok(undefined);
};

type DeductionIdentity = Pick<
  typeof invoices.$inferSelect,
  "documentType" | "sellerProfileId" | "currency"
>;

/** What an invoice update does to the draft's deductions. */
type AdvanceDeductionChange =
  | { type: "unchanged" }
  | {
      type: "replace";
      deductions: readonly AdvanceDeductionRequest[];
      previous: ClearedDeductions;
    };

type PlanAdvanceDeductionChangeOptions = {
  invoiceId: SafeId<"invoice">;
  existing: DeductionIdentity &
    Pick<typeof invoices.$inferSelect, "finalizedAt">;
  /** The update's values; an omitted seller or currency stays as it is. */
  changes: Pick<DeductionIdentity, "documentType"> &
    Partial<Pick<DeductionIdentity, "sellerProfileId" | "currency">>;
  /** `advanceDeductions` from the update; undefined leaves them as they are. */
  requested: readonly AdvanceDeductionRequest[] | undefined;
};

/**
 * Decides an update's deduction change before the invoice row is written.
 * A replacement clears the stored rows first, so the database guard checks a
 * new seller, currency or document type only against the rows that replace
 * them; without one, a change to those fields is refused while deductions
 * exist.
 */
export const planAdvanceDeductionChange = async (
  tx: Transaction,
  {
    invoiceId,
    existing,
    changes,
    requested,
  }: PlanAdvanceDeductionChangeOptions,
): Promise<Result<AdvanceDeductionChange, HandlerError>> => {
  if (requested !== undefined) {
    if (existing.finalizedAt !== null) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "advance_deduction_refused",
          message:
            "Issued invoice content cannot be edited; create a credit note instead",
        }),
      );
    }
    return Result.ok({
      type: "replace",
      deductions: requested,
      previous: await clearAdvanceDeductions(tx, invoiceId),
    });
  }
  const identityChanged =
    changes.documentType !== existing.documentType ||
    (changes.sellerProfileId !== undefined &&
      changes.sellerProfileId !== existing.sellerProfileId) ||
    (changes.currency !== undefined && changes.currency !== existing.currency);
  if (identityChanged && (await invoiceHasAdvanceDeductions(tx, invoiceId))) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "advance_deduction_refused",
        message:
          "Deducted advances fix the invoice's document type, seller and currency",
        hint: "Send advanceDeductions: [] with this change to remove the deductions, then deduct advances that match.",
      }),
    );
  }
  return Result.ok({ type: "unchanged" });
};

/** Writes a planned replacement after the invoice row; the caller recalculates totals. */
export const applyAdvanceDeductionChange = async (
  tx: Transaction,
  change: AdvanceDeductionChange,
  options: Omit<InsertAdvanceDeductionsOptions, "deductions" | "previous">,
): Promise<Result<void, HandlerError>> => {
  switch (change.type) {
    case "unchanged":
      return Result.ok(undefined);
    case "replace":
      return await insertAdvanceDeductions(tx, {
        ...options,
        deductions: change.deductions,
        previous: change.previous,
      });
    default:
      change satisfies never;
      return panic("Unknown advance deduction change");
  }
};

/** Whether a draft carries deductions, which pin its seller, currency and type. */
const invoiceHasAdvanceDeductions = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
) =>
  (
    await tx
      .select({ id: invoiceAdvanceDeductions.id })
      .from(invoiceAdvanceDeductions)
      .where(eq(invoiceAdvanceDeductions.invoiceId, invoiceId))
      .limit(1)
  ).length > 0;

/** The gross live invoices deduct from one advance. */
export const liveDeductedAmount = async (
  tx: Transaction,
  advanceInvoiceId: SafeId<"invoice">,
) =>
  grossOf(
    bucketsOf(
      await deductedElsewhere(tx, {
        advanceIds: [advanceInvoiceId],
        exceptInvoiceId: null,
      }),
      advanceInvoiceId,
    ),
  );

/** The refusal for a change a live deduction of this advance depends on. */
export const advanceDeductedError = (message: string) =>
  new HandlerError({
    status: 409,
    code: "advance_deducted",
    message,
    hint: "Void the final invoice that deducts this advance first (a reverted one is issued again, then voided), or remove the deduction from a draft that was never issued.",
  });

/**
 * Where an advance's payments went: each live or void invoice that deducts
 * it, with the gross it takes. Read through the final invoices' own row
 * security, as every deduction is.
 */
export const readAdvanceDeductionUses = async (
  tx: Transaction,
  advanceInvoiceId: SafeId<"invoice">,
) => {
  const read = await readBounded(
    tx
      .select({
        invoiceId: invoiceAdvanceDeductions.invoiceId,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        amount:
          sql<number>`sum(${invoiceAdvanceDeductions.grossAmount})::bigint`.mapWith(
            Number,
          ),
      })
      .from(invoiceAdvanceDeductions)
      .innerJoin(invoices, eq(invoices.id, invoiceAdvanceDeductions.invoiceId))
      .where(eq(invoiceAdvanceDeductions.advanceInvoiceId, advanceInvoiceId))
      .groupBy(
        invoiceAdvanceDeductions.invoiceId,
        invoices.invoiceNumber,
        invoices.status,
        invoices.createdAt,
      )
      .orderBy(
        asc(invoices.createdAt),
        asc(invoiceAdvanceDeductions.invoiceId),
      ),
    DEDUCTION_USES_LISTED,
  );
  if (read.type === "overflow") {
    return read;
  }
  return {
    type: read.type,
    rows: read.rows.map((row) => ({
      invoiceId: row.invoiceId,
      invoiceNumber: row.invoiceNumber,
      status: row.status,
      amount: cents(row.amount),
    })),
  };
};

/**
 * The paid, not fully deducted advances a draft final invoice that was never
 * issued can deduct: issued by its seller to its client for its matter, in
 * its currency, with no live credit note. `deductibleAmount` is what the
 * advance has paid and other live invoices do not deduct; the draft's own
 * lines at the advance's VAT rates bound the deduction separately.
 */
export const readDeductibleAdvances = async (
  tx: Transaction,
  final: FinalInvoice,
) => {
  if (
    final.documentType !== "invoice" ||
    final.status !== INVOICE_STATUS.DRAFT ||
    final.finalizedAt !== null ||
    final.sellerProfileId === null
  ) {
    return { type: "complete" as const, rows: [] as const };
  }
  const paidSql = sql`(SELECT coalesce(sum(p.amount), 0) FROM public.invoice_payments p WHERE p.invoice_id = ${invoices.id} AND p.voided_at IS NULL)`;
  const deductedSql = sql`(SELECT coalesce(sum(d.gross_amount), 0) FROM public.invoice_advance_deductions d JOIN public.invoices f ON f.id = d.invoice_id WHERE d.advance_invoice_id = ${invoices.id} AND f.status <> 'void' AND d.invoice_id <> ${final.id})`;
  const read = await readBounded(
    tx
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        invoiceDate: invoices.invoiceDate,
        totalAmount: invoices.totalAmount,
        paidAmount: sql<number>`${paidSql}::bigint`.mapWith(Number),
        deductedAmount: sql<number>`${deductedSql}::bigint`.mapWith(Number),
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.organizationId, final.organizationId),
          eq(invoices.documentType, "advance"),
          inArray(invoices.status, [...ISSUED_STATUSES]),
          eq(invoices.sellerProfileId, final.sellerProfileId),
          final.clientId === null
            ? isNull(invoices.clientId)
            : eq(invoices.clientId, final.clientId),
          final.workspaceId === null
            ? isNull(invoices.workspaceId)
            : eq(invoices.workspaceId, final.workspaceId),
          eq(invoices.currency, final.currency),
          sql`NOT EXISTS (SELECT 1 FROM public.invoices credit WHERE credit.original_invoice_id = ${invoices.id} AND credit.document_type = 'credit_note' AND credit.status <> 'void')`,
          sql`${paidSql} > ${deductedSql}`,
        ),
      )
      .orderBy(asc(invoices.invoiceDate), asc(invoices.id)),
    DEDUCTIBLE_ADVANCES_LISTED,
  );
  if (read.type === "overflow") {
    return read;
  }
  return {
    type: read.type,
    rows: read.rows.map((row) => {
      const { paidAmount, deductedAmount } = row;
      return {
        id: row.id,
        invoiceNumber: row.invoiceNumber,
        invoiceDate: row.invoiceDate,
        totalAmount: row.totalAmount,
        paidAmount: cents(paidAmount),
        deductedAmount: cents(deductedAmount),
        deductibleAmount: cents(paidAmount - deductedAmount),
      };
    }),
  };
};
