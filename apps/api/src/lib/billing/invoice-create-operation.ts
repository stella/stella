import { panic, Result } from "better-result";
import { and, eq, inArray, isNotNull, isNull, max, sql } from "drizzle-orm";
import type * as v from "valibot";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { INVOICED_WORK } from "@stll/api-contract/billing";
import { compareCodeUnit } from "@stll/collation";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { parsePlainDate } from "@stll/time";

import { lifecycleIs } from "@/api/db/literal-comparison";
import { anyOf } from "@/api/db/predicates";
import type { SafeDbError } from "@/api/db/safe-db-types";
import {
  BILLING_STATUS,
  expenses,
  INVOICE_ATTACHMENT,
  INVOICE_BILLING_PURPOSE,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  timeEntries,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { requestedSellerRefusal } from "@/api/lib/billing/credit-note-seller";
import { INVOICE_ENTRIES_MODIFIED_MESSAGE } from "@/api/lib/billing/invoice-concurrent-modification";
import type {
  createInvoiceBodySchema,
  instructedInvoiceBody,
} from "@/api/lib/billing/invoice-create-contract";
import {
  notCreditable,
  type tInvoiceDocumentType,
  validateInvoiceDocument,
} from "@/api/lib/billing/invoice-document-type";
import {
  attachedEntryLineDrafts,
  type AttachedEntryLineDraftsOptions,
  creditLineDraft,
  insertInvoiceLines,
  type InvoiceLineDraft,
  type LineVat,
  manualLineDraft,
  recalculateInvoiceTotals,
} from "@/api/lib/billing/invoice-lines";
import {
  paymentInstructionPaused,
  paymentInstructionRefusal,
  paymentInstructionWritesEnabled,
  supportsPaymentInstruction,
} from "@/api/lib/billing/invoice-payment-instruction";
import {
  draftVatDate,
  invoiceLineVat,
  resolveInvoicePrefill,
} from "@/api/lib/billing/invoice-prefill";
import {
  buyerSnapshotOf,
  type InvoiceBuyerSnapshot,
  latestDate,
} from "@/api/lib/billing/invoice-prefill.logic";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import { canApproveTimeEntries } from "@/api/lib/billing/time-entry-authorization";
import { guardRunningTimeEntries } from "@/api/lib/billing/time-entry-running";
import type { SafeId } from "@/api/lib/branded-types";
import { lockBillingArrangement } from "@/api/lib/db/aggregate-lock";
import type { AcquiredInvoiceMatterLocks } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  claimInvoiceExpenses,
  claimInvoiceTimeEntries,
} from "@/api/lib/db/transitions";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { cents, type CentsAmount } from "@/api/lib/money";
import {
  type AuthorizedMemberRole,
  hasMemberPermission,
} from "@/api/lib/permission-authorization";
import { PG_ERROR } from "@/api/lib/pg-error";

type InvoiceDocumentType = v.InferOutput<typeof tInvoiceDocumentType>;

type CreateInvoiceResult = {
  id: SafeId<"invoice">;
  invoiceNumber: string | null;
  totalAmount: CentsAmount;
  entryCount: number;
  expenseCount: number;
};
type CreateInvoiceBody = v.InferOutput<typeof createInvoiceBodySchema> &
  Partial<
    Pick<v.InferOutput<typeof instructedInvoiceBody>, "paymentInstruction">
  >;
// The request with its optional lists resolved once, so no step re-defaults them.
type CreateInvoiceInput = Omit<
  CreateInvoiceBody,
  "expenseIds" | "entryAdjustments" | "creditLines"
> & {
  expenseIds: NonNullable<CreateInvoiceBody["expenseIds"]>;
  entryAdjustments: NonNullable<CreateInvoiceBody["entryAdjustments"]>;
  creditLines: NonNullable<CreateInvoiceBody["creditLines"]>;
};
export const createInvoiceInput = ({
  expenseIds = [],
  entryAdjustments = [],
  creditLines = [],
  ...rest
}: CreateInvoiceBody): CreateInvoiceInput => ({
  ...rest,
  expenseIds,
  entryAdjustments,
  creditLines,
});

/** Credit-note lines for one matter of the original, in request order. */
type CreditLineGroup = {
  workspaceId: SafeId<"workspace">;
  drafts: InvoiceLineDraft[];
};

type ResolveCreditLinesOptions = {
  organizationId: SafeId<"organization">;
  /** The invoice a credit note corrects; any other document has none. */
  originalInvoiceId: SafeId<"invoice"> | null;
  creditLines: CreateInvoiceInput["creditLines"];
};
/**
 * The credit-note lines for the requested lines of the original. The caller
 * holds the original's row lock (`validateInvoiceDocument`), which serializes
 * every credit of it. The full-credit index backs the precheck. Recalculating
 * the draft totals also checks cumulative amounts, including later edits.
 */
const resolveCreditLines = async (
  tx: Transaction,
  { organizationId, originalInvoiceId, creditLines }: ResolveCreditLinesOptions,
): Promise<Result<CreditLineGroup[], HandlerError>> => {
  if (creditLines.length === 0) {
    return Result.ok([]);
  }
  if (originalInvoiceId === null) {
    return Result.err(
      notCreditable(
        "Only a credit note can credit lines of an original invoice",
        "Pass documentType credit_note and originalInvoiceId with creditLines.",
      ),
    );
  }
  const lineIds = creditLines.map((credit) => credit.lineId);
  if (new Set(lineIds).size !== lineIds.length) {
    return Result.err(
      notCreditable(
        "Each original line can be credited once per credit note",
        "List every line id in creditLines once.",
      ),
    );
  }
  const originals = await tx
    .select({
      id: invoiceLines.id,
      workspaceId: invoiceLines.workspaceId,
      description: invoiceLines.description,
      quantity: invoiceLines.quantity,
      unit: invoiceLines.unit,
      unitPrice: invoiceLines.unitPrice,
      netAmount: invoiceLines.netAmount,
      vatRateBps: invoiceLines.vatRateBps,
      vatTreatment: invoiceLines.vatTreatment,
      exemptionReason: invoiceLines.exemptionReason,
      releasedAt: invoiceLines.releasedAt,
    })
    .from(invoiceLines)
    .where(
      and(
        eq(invoiceLines.organizationId, organizationId),
        eq(invoiceLines.invoiceId, originalInvoiceId),
        inArray(invoiceLines.id, lineIds),
      ),
    );
  const byId = new Map<string, (typeof originals)[number]>();
  for (const line of originals) {
    byId.set(line.id, line);
  }
  // A line a credit note credits in full, issued or still a draft, takes no
  // further credit of any kind: an amount on top would over-credit the line.
  const credited = await tx
    .select({ id: invoiceLines.creditedLineId })
    .from(invoiceLines)
    .where(
      and(
        eq(invoiceLines.organizationId, organizationId),
        isNotNull(invoiceLines.creditedLineId),
        inArray(invoiceLines.creditedLineId, lineIds),
      ),
    )
    .limit(1);
  if (credited.length > 0) {
    return Result.err(
      notCreditable(
        "A requested line is already credited in full",
        "Read the original with invoices.get and omit lines another credit note credits in full.",
      ),
    );
  }
  const groups = new Map<SafeId<"workspace">, InvoiceLineDraft[]>();
  for (const credit of creditLines) {
    const original = byId.get(credit.lineId);
    if (original === undefined) {
      return Result.err(
        notCreditable(
          "A requested line is not a line of the original invoice",
          "Read the original with invoices.get and pass the ids of its lines.",
        ),
      );
    }
    if (original.releasedAt !== null) {
      return Result.err(
        notCreditable(
          "A requested line no longer bills its work",
          "Credit only lines that still bill their work.",
        ),
      );
    }
    const draft = (() => {
      switch (credit.type) {
        case "full":
          return Result.ok(creditLineDraft(original, { type: "full" }));
        case "amount":
          return credit.netAmountMinor > Math.abs(original.netAmount)
            ? Result.err(
                notCreditable(
                  "A credited amount exceeds its original line",
                  "Credit at most the line's net amount, or credit the line in full.",
                ),
              )
            : Result.ok(
                creditLineDraft(original, {
                  type: "amount",
                  netAmount: cents(credit.netAmountMinor),
                }),
              );
        default:
          credit satisfies never;
          return panic("Unknown credit line kind");
      }
    })();
    if (draft.isErr()) {
      return Result.err(draft.error);
    }
    const group = groups.get(original.workspaceId);
    if (group === undefined) {
      groups.set(original.workspaceId, [draft.value]);
    } else {
      group.push(draft.value);
    }
  }
  return Result.ok(
    [...groups].map(([workspaceId, drafts]) => ({ workspaceId, drafts })),
  );
};
export type ClientInvoiceMatterSelection = {
  workspaceId: SafeId<"workspace">;
  timeEntryIds: readonly SafeId<"timeEntry">[];
  expenseIds: readonly SafeId<"expense">[];
};

type CreationSelection = Pick<
  CreateDraftInvoiceOptions,
  "workspaceId" | "body" | "memberRole" | "clientMatters"
>;

const readCreationWork = async (
  tx: Transaction,
  groups: readonly ClientInvoiceMatterSelection[],
) => {
  const hours = groups.filter((group) => group.timeEntryIds.length > 0);
  const expensesByMatter = groups.filter(
    (group) => group.expenseIds.length > 0,
  );
  const entries =
    hours.length === 0
      ? []
      : await tx
          .select({
            id: timeEntries.id,
            workspaceId: timeEntries.workspaceId,
            status: timeEntries.status,
            billable: timeEntries.billable,
            currency: timeEntries.currency,
            invoiceId: timeEntries.invoiceId,
          })
          .from(timeEntries)
          .where(
            and(
              eq(timeEntries.activityGroup, TIME_ENTRY_ACTIVITY_GROUP.CLIENT),
              anyOf(
                hours.map((group) =>
                  and(
                    eq(timeEntries.workspaceId, group.workspaceId),
                    inArray(timeEntries.id, [...group.timeEntryIds]),
                  ),
                ),
              ),
            ),
          );
  const costs =
    expensesByMatter.length === 0
      ? []
      : await tx
          .select({
            workspaceId: expenses.workspaceId,
            status: expenses.status,
            billable: expenses.billable,
            invoiceId: expenses.invoiceId,
            currency: expenses.currency,
          })
          .from(expenses)
          .where(
            anyOf(
              expensesByMatter.map((group) =>
                and(
                  eq(expenses.workspaceId, group.workspaceId),
                  inArray(expenses.id, [...group.expenseIds]),
                ),
              ),
            ),
          );
  if (
    entries.length !==
    hours.reduce((n, group) => n + group.timeEntryIds.length, 0)
  ) {
    return { entries, costs, missing: "Some time entries were not found" };
  }
  const missing =
    costs.length !==
    expensesByMatter.reduce((n, group) => n + new Set(group.expenseIds).size, 0)
      ? "Some expenses were not found"
      : null;
  return { entries, costs, missing };
};

type InvoicedWorkOptions = Pick<
  CreationSelection,
  "clientMatters" | "memberRole"
> & {
  work: Awaited<ReturnType<typeof readCreationWork>>;
  draftId?: SafeId<"invoice">;
};

const invoicedWorkRefusal = async (
  tx: Transaction,
  { clientMatters, memberRole, work, draftId }: InvoicedWorkOptions,
) => {
  // A short claim can already have attached some rows to this transaction's draft.
  const onAnotherInvoice = ({
    invoiceId,
  }: {
    invoiceId: SafeId<"invoice"> | null;
  }) => invoiceId !== null && invoiceId !== draftId;
  if (
    !work.entries.some(onAnotherInvoice) &&
    !work.costs.some(onAnotherInvoice)
  ) {
    return null;
  }

  // A client invoice claims each matter separately. The first refusal cannot
  // choose a destination for work on several different invoices.
  const selected =
    clientMatters && clientMatters.length > 1
      ? await readCreationWork(tx, clientMatters)
      : work;
  const time = selected.entries.some(onAnotherInvoice);
  const claimed = [...selected.entries, ...selected.costs].filter(
    onAnotherInvoice,
  );
  const ids = new Set(claimed.map(({ invoiceId }) => invoiceId));
  const [id] = ids;
  const workspaceId = claimed
    .map((row) => row.workspaceId)
    .filter((matter) => matter !== null)
    .toSorted(compareCodeUnit)
    .at(0);
  // A readable entry alone does not grant access to its whole client invoice.
  const invoice =
    !selected.missing &&
    id &&
    workspaceId &&
    ids.size === 1 &&
    hasMemberPermission(memberRole, BILLING_MATTER_READ_PERMISSION)
      ? await tx.query.invoices.findFirst({
          where: {
            id: { eq: id },
            RAW: (table) => invoiceInMatter(table, workspaceId),
          },
          columns: { id: true },
        })
      : undefined;
  return new HandlerError({
    status: 409,
    code: time ? INVOICED_WORK.timeEntry : INVOICED_WORK.expense,
    message: time
      ? "One of the selected time entries is already on another invoice."
      : "One of the selected expenses is already on another invoice.",
    hint: "Reload the available work and select what is still billable.",
    existingInvoice:
      invoice && workspaceId
        ? { workspaceId, invoiceId: invoice.id }
        : undefined,
  });
};

type InvoiceCreationEntryOptions = CreationSelection & {
  flatFee: CentsAmount | null;
};
const validateCreationEntries = async (
  tx: Transaction,
  {
    workspaceId,
    memberRole,
    clientMatters,
    body,
    flatFee,
  }: InvoiceCreationEntryOptions,
) => {
  const work = await readCreationWork(tx, [
    {
      workspaceId,
      timeEntryIds: body.timeEntryIds,
      expenseIds: body.expenseIds,
    },
  ]);
  const { entries: selected, costs } = work;
  if (work.missing) {
    return Result.err(new HandlerError({ status: 400, message: work.missing }));
  }
  const conflict = await invoicedWorkRefusal(tx, {
    clientMatters,
    memberRole,
    work,
  });
  if (conflict) {
    return Result.err(conflict);
  }
  const invalidTime = selected.some(
    (entry) =>
      entry.status !== BILLING_STATUS.APPROVED ||
      (flatFee === null && !entry.billable),
  );
  if (
    invalidTime ||
    costs.some(
      (expense) =>
        expense.status !== BILLING_STATUS.APPROVED || !expense.billable,
    )
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: invalidTime
          ? "All entries must be approved and billable for hourly billing"
          : "All expenses must be approved and billable",
      }),
    );
  }
  const timeCurrencyMismatch =
    flatFee === null &&
    selected.some((entry) => entry.currency !== body.currency);
  if (
    timeCurrencyMismatch ||
    costs.some((expense) => expense.currency !== body.currency)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: timeCurrencyMismatch
          ? "All time entries must match the invoice currency"
          : "All expenses must match the invoice currency",
      }),
    );
  }
  const adjusted = new Set(
    body.entryAdjustments.map((entry) => entry.timeEntryId),
  );
  const selectedIds = new Set<string>(body.timeEntryIds);
  if (
    adjusted.size !== body.entryAdjustments.length ||
    [...adjusted].some((id) => !selectedIds.has(id))
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "invalid_entry_adjustments",
        message:
          "Each entry adjustment must name a distinct entry from timeEntryIds",
        hint: "Adjust only entries listed in timeEntryIds, once each.",
      }),
    );
  }
  return Result.ok(undefined);
};

const createInvoiceLineDrafts = (
  entries: AttachedEntryLineDraftsOptions["timeEntryRows"],
  attachedExpenses: AttachedEntryLineDraftsOptions["expenseRows"],
  flatFee: CentsAmount | null,
  vat: LineVat,
): Result<InvoiceLineDraft[], HandlerError> => {
  if (flatFee === null) {
    return Result.ok(
      attachedEntryLineDrafts({
        timeEntryRows: entries,
        expenseRows: attachedExpenses,
        vat,
      }),
    );
  }
  return manualLineDraft({
    description: "Flat fee",
    quantity: "1",
    unit: null,
    unitPrice: flatFee,
    ...vat,
  }).map((fee) => [
    { ...fee, billingPurpose: INVOICE_BILLING_PURPOSE.FLAT_FEE } as const,
  ]);
};

type EntryAdjustmentOptions = {
  actorUserId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  adjustments: CreateInvoiceInput["entryAdjustments"];
  memberRole: AuthorizedMemberRole;
  recordAuditEvent: AuditRecorder;
};
/**
 * Writes billed minutes and no-charge onto approved entries before they are
 * claimed, so the invoice line and the entry agree. Writing down or waiving
 * time is an approval decision, so it needs the approve permission.
 */
const applyEntryAdjustments = async (
  tx: Transaction,
  {
    actorUserId,
    workspaceId,
    adjustments,
    memberRole,
    recordAuditEvent,
  }: EntryAdjustmentOptions,
): Promise<Result<void, HandlerError>> => {
  if (adjustments.length === 0) {
    return Result.ok(undefined);
  }
  const runningError = await guardRunningTimeEntries({
    tx,
    workspaceId,
    actorUserId,
    selection: {
      type: "entries",
      ids: adjustments.map((entry) => entry.timeEntryId),
    },
  });
  if (runningError) {
    return Result.err(runningError);
  }
  if (!canApproveTimeEntries(memberRole)) {
    return Result.err(
      new HandlerError({
        status: 403,
        code: "entry_adjustment_forbidden",
        message:
          "Changing billed time needs permission to approve time entries",
        hint: "Omit entryAdjustments, or ask someone who approves time to create the invoice.",
      }),
    );
  }
  const before = await tx
    .select({
      id: timeEntries.id,
      billedMinutes: timeEntries.billedMinutes,
      noCharge: timeEntries.noCharge,
    })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.workspaceId, workspaceId),
        inArray(
          timeEntries.id,
          adjustments.map((entry) => entry.timeEntryId),
        ),
        lifecycleIs(timeEntries.status, BILLING_STATUS.APPROVED),
        isNull(timeEntries.invoiceId),
      ),
    );
  const previous = new Map(before.map((row) => [row.id, row]));
  const changed = adjustments.filter((entry) => {
    const row = previous.get(entry.timeEntryId);
    return (
      row !== undefined &&
      (row.billedMinutes !== entry.billedMinutes ||
        row.noCharge !== entry.noCharge)
    );
  });
  if (changed.length > 0) {
    const billedMinutesCase = sql.join(
      changed.map(
        (entry) =>
          sql`WHEN ${timeEntries.id} = ${entry.timeEntryId} THEN ${entry.billedMinutes}::integer`,
      ),
      sql` `,
    );
    const noChargeCase = sql.join(
      changed.map(
        (entry) =>
          sql`WHEN ${timeEntries.id} = ${entry.timeEntryId} THEN ${entry.noCharge}::boolean`,
      ),
      sql` `,
    );
    await tx
      .update(timeEntries)
      .set({
        billedMinutes: sql<number>`CASE ${billedMinutesCase} ELSE ${timeEntries.billedMinutes} END`,
        noCharge: sql<boolean>`CASE ${noChargeCase} ELSE ${timeEntries.noCharge} END`,
      })
      .where(
        and(
          eq(timeEntries.workspaceId, workspaceId),
          inArray(
            timeEntries.id,
            changed.map((entry) => entry.timeEntryId),
          ),
        ),
      );
    await recordAuditEvent(
      tx,
      changed.map((entry) => {
        const row = previous.get(entry.timeEntryId);
        return {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
          resourceId: entry.timeEntryId,
          changes: {
            billedMinutes: {
              old: row?.billedMinutes ?? null,
              new: entry.billedMinutes,
            },
            noCharge: { old: row?.noCharge ?? null, new: entry.noCharge },
          },
        };
      }),
    );
  }
  return Result.ok(undefined);
};

type NewDraftSupplyDateOptions = Pick<
  CreateInvoiceInput,
  "expenseIds" | "invoiceDate" | "taxableSupplyDate" | "timeEntryIds"
> & {
  organizationId: SafeId<"organization">;
  workspaceIds: readonly SafeId<"workspace">[];
};

/**
 * The supply date a new draft stores. An omitted date is the last day of the
 * included work, which is when the supply took place; an explicit null leaves
 * the draft without one.
 */
export const newDraftSupplyDate = async (
  tx: Transaction,
  {
    organizationId,
    workspaceIds,
    invoiceDate,
    taxableSupplyDate,
    timeEntryIds,
    expenseIds,
  }: NewDraftSupplyDateOptions,
): Promise<string | null> => {
  if (taxableSupplyDate !== undefined) {
    return taxableSupplyDate;
  }
  const [entryDates, expenseDates] = await Promise.all([
    timeEntryIds.length === 0
      ? []
      : tx
          .select({ date: max(timeEntries.dateWorked) })
          .from(timeEntries)
          .where(
            and(
              eq(timeEntries.organizationId, organizationId),
              inArray(timeEntries.workspaceId, workspaceIds),
              inArray(timeEntries.id, timeEntryIds),
            ),
          ),
    expenseIds.length === 0
      ? []
      : tx
          .select({ date: max(expenses.dateIncurred) })
          .from(expenses)
          .where(
            and(
              eq(expenses.organizationId, organizationId),
              inArray(expenses.workspaceId, workspaceIds),
              inArray(expenses.id, expenseIds),
            ),
          ),
  ]);
  return latestDate(
    [...entryDates, ...expenseDates].flatMap(({ date }) =>
      date === null ? [] : [date],
    ),
    invoiceDate,
  );
};

/** The issue date plus the payment term, as an ISO date. */
const dueDateAfter = (invoiceDate: string, days: number) =>
  parsePlainDate(invoiceDate)?.add({ days }).toString() ?? null;

type CreationDefaultsOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  body: CreateInvoiceInput;
  documentType: InvoiceDocumentType;
  flatFee: CentsAmount | null;
};
/**
 * The prefill a new draft starts from and the dates it implies. Explicit
 * dates in the request win; a credit note is not prefilled.
 */
const resolveCreationDefaults = async (
  tx: Transaction,
  {
    organizationId,
    workspaceId,
    body,
    documentType,
    flatFee,
  }: CreationDefaultsOptions,
) => {
  if (flatFee !== null && body.expenseIds.length > 0) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "flat_fee_expenses",
        message: "A flat-fee invoice bills its agreed fee as its only line",
        hint: "Omit expenseIds for this matter, or bill the expenses on a separate invoice after changing the arrangement.",
      }),
    );
  }
  const taxableSupplyDate =
    documentType === "credit_note"
      ? (body.taxableSupplyDate ?? null)
      : await newDraftSupplyDate(tx, {
          ...body,
          organizationId,
          workspaceIds: [workspaceId],
        });
  const resolvedPrefill = await resolveInvoicePrefill(tx, {
    organizationId,
    workspaceId,
    sellerProfileId: body.sellerProfileId,
    supplyDate: draftVatDate({
      taxableSupplyDate,
      invoiceDate: body.invoiceDate,
    }),
  });
  const prefill = documentType === "credit_note" ? null : resolvedPrefill;
  if (prefill?.sellerSource === "not_found") {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "seller_profile_not_found",
        message: "Seller profile not found or archived",
        hint: "List seller profiles with seller-profiles.list and pass an active sellerProfileId, or omit it to use the default.",
      }),
    );
  }
  const dueDate =
    body.dueDate === undefined && prefill !== null
      ? dueDateAfter(body.invoiceDate, prefill.dueDays)
      : (body.dueDate ?? null);
  return Result.ok({
    prefill,
    taxableSupplyDate,
    dueDate,
    language: body.language ?? resolvedPrefill.language,
  });
};

/**
 * The buyer a new draft carries: a credit note corrects its original, so it is
 * addressed to the original's buyer; any other document takes the prefill.
 */
const draftBuyer = ({
  documentType,
  originalScope,
  prefill,
}: {
  documentType: InvoiceDocumentType;
  originalScope: InvoiceBuyerSnapshot | null | undefined;
  prefill: { buyer: InvoiceBuyerSnapshot } | null;
}): InvoiceBuyerSnapshot | undefined =>
  documentType === "credit_note" && originalScope
    ? buyerSnapshotOf(originalScope)
    : prefill?.buyer;

type CreateDraftInvoiceOptions = {
  clientMatters?: readonly ClientInvoiceMatterSelection[] | undefined;
  actorUserId: SafeId<"user">;
  clientId?: SafeId<"contact">;
  memberRole: AuthorizedMemberRole;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  body: CreateInvoiceInput;
  recordAuditEvent: AuditRecorder;
};
type CreationMatterLocks =
  { type: "single_matter" } | AcquiredInvoiceMatterLocks;
const requestedMethod = (body: CreateInvoiceInput) =>
  body.paymentInstruction?.method ?? null;

const instructionRefusal = ({
  body,
  documentType,
  clientId,
  prefill,
}: {
  body: CreateInvoiceInput;
  documentType: InvoiceDocumentType;
  clientId: CreateDraftInvoiceOptions["clientId"];
  prefill: {
    buyer: Pick<InvoiceBuyerSnapshot, "buyerCountry">;
    seller: { id: SafeId<"sellerProfile">; country: string | null } | null;
  } | null;
}) => {
  if (body.paymentInstruction === undefined) {
    return null;
  }
  if (!paymentInstructionWritesEnabled()) {
    return paymentInstructionPaused();
  }
  // The client-wide composer also uses this operation before widening scope.
  if (
    clientId !== undefined ||
    documentType !== "invoice" ||
    body.sellerProfileId === undefined ||
    body.sellerProfileId !== prefill?.seller?.id ||
    !supportsPaymentInstruction({
      currency: body.currency,
      buyerCountry: prefill.buyer.buyerCountry,
      sellerCountry: prefill.seller.country,
    })
  ) {
    return paymentInstructionRefusal();
  }
  return null;
};
type CheckCreationOptions = CreationSelection & {
  organizationId: SafeId<"organization">;
  matterLocks: CreationMatterLocks;
};
/** Everything that can refuse a create before anything is written. */
const checkCreation = async (
  tx: Transaction,
  {
    organizationId,
    workspaceId,
    memberRole,
    clientMatters,
    body,
    matterLocks,
  }: CheckCreationOptions,
) => {
  const arrangement = await lockBillingArrangement(tx, workspaceId);
  const flatFee =
    (body.documentType ?? "invoice") === "invoice" &&
    arrangement?.mode === "flat_fee"
      ? arrangement.flatFeeAmount
      : null;
  if (flatFee !== null && arrangement?.currency !== body.currency) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "billing_currency_mismatch",
        message: "A flat-fee invoice must use the arrangement currency",
        hint: "Read rates.arrangement.get for this matter, then retry invoices.create with the returned currency.",
      }),
    );
  }
  const entries = await validateCreationEntries(tx, {
    clientMatters,
    workspaceId,
    memberRole,
    body,
    flatFee,
  });
  if (entries.isErr()) {
    return Result.err(entries.error);
  }
  const documentType = body.documentType ?? "invoice";
  const originalInvoiceId = body.originalInvoiceId ?? null;
  if (
    documentType === "credit_note" &&
    (body.timeEntryIds.length > 0 || body.expenseIds.length > 0)
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        message: "Credit notes cannot bill time entries or expenses",
      }),
    );
  }
  const valid = await validateInvoiceDocument(tx, {
    workspaceId,
    documentType,
    originalInvoiceId,
    currency: body.currency,
  });
  if (valid.isErr()) {
    return Result.err(valid.error);
  }
  const originalScope =
    originalInvoiceId === null
      ? null
      : await tx.query.invoices.findFirst({
          where: {
            id: { eq: originalInvoiceId },
            organizationId: { eq: organizationId },
          },
          columns: {
            workspaceId: true,
            clientId: true,
            sellerProfileId: true,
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
  const quotaMatters = new Set<SafeId<"workspace">>();
  switch (matterLocks.type) {
    case "single_matter":
      quotaMatters.add(workspaceId);
      break;
    case "acquired": {
      if (
        originalInvoiceId !== matterLocks.invoiceId ||
        documentType !== "credit_note"
      ) {
        return panic(
          "Credit creation locks do not belong to the original invoice",
        );
      }
      if (originalScope === null || originalScope === undefined) {
        return Result.err(
          new HandlerError({
            status: 422,
            message: "Original invoice not found in this matter",
          }),
        );
      }
      const participantRead = await readBounded(
        tx
          .selectDistinct({ workspaceId: invoiceLines.workspaceId })
          .from(invoiceLines)
          .where(
            and(
              eq(invoiceLines.organizationId, organizationId),
              eq(invoiceLines.invoiceId, originalInvoiceId),
            ),
          ),
        LIMITS.invoiceLinesPerInvoice,
      );
      if (participantRead.type === "overflow") {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "invoice_participation_changed",
            message: "Invoice matters changed; reload and try again",
          }),
        );
      }
      const participants = participantRead.rows;
      if (originalScope.workspaceId !== null) {
        quotaMatters.add(originalScope.workspaceId);
      }
      for (const participant of participants) {
        quotaMatters.add(participant.workspaceId);
      }
      // validateInvoiceDocument holds the original row. Refuse a snapshot
      // expansion without acquiring any new matter lock after it.
      if ([...quotaMatters].some((id) => !matterLocks.workspaceIds.has(id))) {
        return Result.err(
          new HandlerError({
            status: 409,
            code: "invoice_participation_changed",
            message: "Invoice matters changed; reload and try again",
          }),
        );
      }
      break;
    }
    default:
      matterLocks satisfies never;
      return panic("Unknown invoice creation lock scope");
  }
  if (quotaMatters.size > 0) {
    const counts = await tx
      .select({
        count: sql<string>`max(public.stella_matter_invoice_count(quota.matter_id))::text`,
      })
      .from(
        sql`unnest(ARRAY[${sql.join(
          [...quotaMatters].map((id) => sql`${id}::uuid`),
          sql`, `,
        )}]) AS quota(matter_id)`,
      );
    const totalInvoices = parseIntegerToken(
      counts.at(0)?.count ?? panic("Invoice quota aggregate returned no row"),
      { sign: "unsigned" },
    ).unwrap("Invoice quota aggregate must return a safe non-negative integer");
    if (totalInvoices >= LIMITS.invoicesPerWorkspace) {
      return Result.err(
        new HandlerError({
          status: 400,
          message:
            matterLocks.type === "acquired"
              ? "Invoice limit reached for a participating matter"
              : "Invoice limit reached for this workspace",
        }),
      );
    }
  }
  return (
    await resolveCreditLines(tx, {
      organizationId,
      originalInvoiceId,
      creditLines: body.creditLines,
    })
  ).map((creditLines) => ({
    flatFee,
    documentType,
    originalInvoiceId,
    originalScope,
    creditLines,
  }));
};

/** What a new draft's lines come from; only new work needs a VAT decision. */
type DraftBilling =
  | { type: "work"; vat: LineVat; flatFee: CentsAmount | null }
  /** A credit note's lines for the original's lines, by matter. */
  | { type: "credit"; groups: readonly CreditLineGroup[] };

type BillCreatedDraftOptions = CreationSelection & {
  actorUserId: SafeId<"user">;
  auditAction?: typeof AUDIT_ACTION.CREATE | typeof AUDIT_ACTION.UPDATE;
  created: { id: SafeId<"invoice">; invoiceNumber: string | null };
  organizationId: SafeId<"organization">;
  billing: DraftBilling;
  documentType: InvoiceDocumentType;
  originalInvoiceId: SafeId<"invoice"> | null;
  recordAuditEvent: AuditRecorder;
};
/**
 * Claims the requested entries and expenses for a just-inserted draft, writes
 * its lines and totals, and records the creation. A claim that finds fewer
 * rows than requested is a concurrent change; the caller rolls back.
 */
export const billCreatedDraft = async (
  tx: Transaction,
  {
    actorUserId,
    created,
    memberRole,
    clientMatters,
    auditAction = AUDIT_ACTION.CREATE,
    body,
    workspaceId,
    organizationId,
    billing,
    documentType,
    originalInvoiceId,
    recordAuditEvent,
  }: BillCreatedDraftOptions,
): Promise<Result<CreateInvoiceResult, HandlerError>> => {
  // Re-checked under the claim: the caller's check ran before the matter lock.
  const runningError = await guardRunningTimeEntries({
    tx,
    workspaceId,
    actorUserId,
    selection: { type: "entries", ids: body.timeEntryIds },
  });
  if (runningError) {
    return Result.err(runningError);
  }
  const updated = await claimInvoiceTimeEntries({
    tx,
    workspaceId,
    invoiceId: created.id,
    timeEntryIds: body.timeEntryIds,
    currency: body.currency,
    invoiceAttachment:
      billing.type === "work" && billing.flatFee !== null
        ? INVOICE_ATTACHMENT.COVERED
        : INVOICE_ATTACHMENT.CHARGED,
    recordAuditEvent,
  });

  const expenseIds = body.expenseIds;
  const attachedExpenses =
    expenseIds.length === 0
      ? []
      : await claimInvoiceExpenses(tx, {
          workspaceId,
          invoiceId: created.id,
          expenseIds,
          currency: body.currency,
        });
  const linkedCount = updated.length;
  if (
    linkedCount !== body.timeEntryIds.length ||
    attachedExpenses.length !== new Set(body.expenseIds).size
  ) {
    const work = await readCreationWork(tx, [
      {
        workspaceId,
        timeEntryIds: body.timeEntryIds,
        expenseIds: body.expenseIds,
      },
    ]);
    if (!work.missing) {
      const conflict = await invoicedWorkRefusal(tx, {
        clientMatters,
        memberRole,
        work,
        draftId: created.id,
      });
      if (conflict) {
        return Result.err(conflict);
      }
    }
    return Result.err(
      new HandlerError({
        status: 409,
        message: INVOICE_ENTRIES_MODIFIED_MESSAGE,
      }),
    );
  }

  // The lines and totals written below record their own invoice events.
  await recordAuditEvent(tx, [
    {
      action: auditAction,
      resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
      resourceId: created.id,
      metadata: { documentType, originalInvoiceId },
      changes: {
        created: {
          old: null,
          new: {
            invoiceNumber: created.invoiceNumber,
            invoiceDate: body.invoiceDate,
            currency: body.currency,
            ...(body.paymentInstruction
              ? { paymentInstruction: body.paymentInstruction.method }
              : {}),
            entryCount: linkedCount,
            expenseCount: attachedExpenses.length,
            status: INVOICE_STATUS.DRAFT,
          },
        },
      },
    },
    ...attachedExpenses.map((expense) => ({
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.EXPENSE,
      resourceId: expense.id,
      changes: {
        status: { old: BILLING_STATUS.APPROVED, new: BILLING_STATUS.BILLED },
        invoiceId: { old: null, new: created.id },
      },
    })),
  ]);

  const scope = { invoiceId: created.id, workspaceId };
  const drafted =
    billing.type === "credit"
      ? Result.ok(billing.groups)
      : createInvoiceLineDrafts(
          updated,
          attachedExpenses,
          billing.flatFee,
          billing.vat,
        ).map((drafts) => [{ workspaceId, drafts }]);
  if (drafted.isErr()) {
    return Result.err(drafted.error);
  }
  for (const group of drafted.value) {
    // db-await-in-loop: one insert for new work, or one per matter of a credited original, bounded by its line limit; the caller holds the matter locks
    const inserted = await insertInvoiceLines(
      tx,
      { invoiceId: created.id, workspaceId: group.workspaceId, organizationId },
      group.drafts,
      { recordAuditEvent },
    );
    if (inserted.isErr()) {
      return Result.err(inserted.error);
    }
  }
  const totals = await recalculateInvoiceTotals(tx, scope, recordAuditEvent);
  if (totals.isErr()) {
    return Result.err(totals.error);
  }
  const totalAmount = totals.value.grossAmountMinor;
  if (
    body.expectedTotalAmount !== undefined &&
    totalAmount !== body.expectedTotalAmount
  ) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_total_changed",
        message: "The invoice total differs from the reviewed amount",
        hint: "Read invoices.prefill again; the VAT rate for the supply date or the selected items may differ from what was reviewed.",
      }),
    );
  }

  return Result.ok({
    id: created.id,
    invoiceNumber: created.invoiceNumber,
    totalAmount,
    entryCount: linkedCount,
    expenseCount: attachedExpenses.length,
  });
};

export const createDraftInvoice = async (
  tx: Transaction,
  {
    actorUserId,
    memberRole,
    organizationId,
    workspaceId,
    clientId,
    clientMatters,
    body,
    recordAuditEvent,
  }: CreateDraftInvoiceOptions,
): Promise<Result<CreateInvoiceResult, HandlerError>> => {
  let matterLocks: CreationMatterLocks = { type: "single_matter" };
  if (
    body.documentType === "credit_note" &&
    body.originalInvoiceId !== undefined
  ) {
    if (body.timeEntryIds.length > 0 || body.expenseIds.length > 0) {
      return Result.err(
        new HandlerError({
          status: 422,
          message: "Credit notes cannot bill time entries or expenses",
        }),
      );
    }
    const running = await guardRunningTimeEntries({
      tx,
      organizationId,
      workspaceId,
      actorUserId,
      selection: {
        type: "invoice",
        invoiceId: body.originalInvoiceId,
        runningCheck: "additional",
        additionalIds: [],
      },
    });
    if (running.isErr()) {
      return Result.err(running.error);
    }
    matterLocks = running.value;
  } else {
    const runningError = await guardRunningTimeEntries({
      tx,
      workspaceId,
      actorUserId,
      selection: { type: "entries", ids: body.timeEntryIds },
    });
    if (runningError) {
      return Result.err(runningError);
    }
  }
  const checked = await checkCreation(tx, {
    clientMatters,
    organizationId,
    memberRole,
    workspaceId,
    body,
    matterLocks,
  });
  if (checked.isErr()) {
    return Result.err(checked.error);
  }
  const {
    flatFee,
    documentType,
    originalInvoiceId,
    originalScope,
    creditLines,
  } = checked.value;
  const otherSeller = requestedSellerRefusal(
    originalScope,
    body.sellerProfileId,
  );
  if (otherSeller !== null) {
    return Result.err(otherSeller);
  }
  const defaults = await resolveCreationDefaults(tx, {
    organizationId,
    workspaceId,
    body,
    documentType,
    flatFee,
  });
  if (defaults.isErr()) {
    return Result.err(defaults.error);
  }
  const { prefill, taxableSupplyDate, dueDate, language } = defaults.value;
  const refused = instructionRefusal({ body, documentType, clientId, prefill });
  if (refused !== null) {
    return Result.err(refused);
  }
  const billing: Result<DraftBilling, HandlerError> =
    prefill === null
      ? Result.ok({ type: "credit", groups: creditLines })
      : invoiceLineVat(prefill.vat).map((vat) => ({
          type: "work",
          vat,
          flatFee,
        }));
  if (billing.isErr()) {
    return Result.err(billing.error);
  }
  const adjusted = await applyEntryAdjustments(tx, {
    actorUserId,
    workspaceId,
    adjustments: body.entryAdjustments,
    memberRole,
    recordAuditEvent,
  });
  if (adjusted.isErr()) {
    return Result.err(adjusted.error);
  }
  // audit: skip - billCreatedDraft records the create event in this transaction
  const [created] = await tx
    .insert(invoices)
    .values({
      organizationId,
      workspaceId: originalScope?.workspaceId === null ? null : workspaceId,
      clientId: originalScope?.clientId ?? clientId,
      invoiceNumber: body.invoiceNumber ?? null,
      documentType,
      originalInvoiceId,
      billingMode: flatFee === null ? "hourly" : "flat_fee",
      flatFeeAmount: flatFee,
      invoiceDate: body.invoiceDate,
      dueDate,
      taxableSupplyDate,
      reference: body.reference ?? null,
      paymentInstruction: requestedMethod(body),
      currency: body.currency,
      language,
      notes: body.notes ?? null,
      status: INVOICE_STATUS.DRAFT,
      // A credit note corrects its original, so the original's seller issues it.
      sellerProfileId:
        documentType === "credit_note"
          ? (originalScope?.sellerProfileId ?? null)
          : (prefill?.seller?.id ?? null),
      ...draftBuyer({ documentType, originalScope, prefill }),
    })
    .returning({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
    });

  if (!created) {
    return panic("Invoice insert returned no row");
  }

  return await billCreatedDraft(tx, {
    clientMatters,
    actorUserId,
    memberRole,
    created,
    body,
    workspaceId,
    organizationId,
    billing: billing.value,
    documentType,
    originalInvoiceId,
    recordAuditEvent,
  });
};

export const invoiceCreationError = (error: SafeDbError | HandlerError) =>
  DatabaseError.is(error) && error.code === PG_ERROR.UNIQUE_VIOLATION
    ? new HandlerError({
        status: 409,
        message: "An invoice with this number already exists",
      })
    : error;
