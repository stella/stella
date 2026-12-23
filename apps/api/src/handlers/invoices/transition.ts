import { panic, Result } from "better-result";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_ISSUE_BLOCKERS } from "@stll/api-contract/billing";
import {
  INVOICE_COUNTRY_PROFILES,
  invoiceCountryOf,
  type InvoiceDocumentType,
  sellerVatPayerAfterIssue,
  type VatRateCountry,
  vatRateReferenceDate,
  vatTaxPointDate,
} from "@stll/invoicing";

import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import type { SafeDbError } from "@/api/db/safe-db";
import {
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  sellerProfiles,
} from "@/api/db/schema";
import type { InvoiceStatus } from "@/api/db/schema";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  recordBillingCapCrossings,
  recordBillingCapCrossingsForMatters,
} from "@/api/lib/billing/arrangements";
import {
  advanceDeductedError,
  liveDeductedAmount,
} from "@/api/lib/billing/invoice-advance-deductions";
import {
  invoiceContentChanged,
  readInvoiceContent,
  type StatedInvoice,
} from "@/api/lib/billing/invoice-content-revision";
import {
  creditedWorkChanged,
  readCreditedWork,
} from "@/api/lib/billing/invoice-credit-release";
import {
  hasActiveInvoiceCredit,
  invoiceHasCreditedLines,
} from "@/api/lib/billing/invoice-document-type";
import {
  clearInvoiceForIssue,
  type InvoiceIssueClearance,
  invoiceIssueRefusal,
} from "@/api/lib/billing/invoice-issue-readiness";
import {
  lockDraftInvoiceForLines,
  readInvoiceTotals,
  recalculateInvoiceTotals,
} from "@/api/lib/billing/invoice-lines";
import {
  hasActiveInvoicePayments,
  settleCreditedInvoice,
  settleSentInvoice,
} from "@/api/lib/billing/invoice-payments";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import {
  allocateNumber,
  findDefaultNumberSeries,
} from "@/api/lib/billing/number-series";
import { guardRunningTimeEntries } from "@/api/lib/billing/time-entry-running";
import {
  creditNoteIssuable,
  vatConversionOf,
} from "@/api/lib/billing/vat-conversion";
import {
  fetchVatExchangeRate,
  officialRateTransport,
  type VatExchangeRate,
  type VatExchangeRateError,
  type VatRateRequest,
} from "@/api/lib/billing/vat-exchange-rates";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import {
  lockInvoiceInStatus,
  lockSellerProfileForIssue,
} from "@/api/lib/db/aggregate-lock";
import type {
  AcquiredInvoiceMatterLocks,
  InvoiceMatterLocks,
} from "@/api/lib/db/aggregate-lock";
import { TRANSITIONS as DATABASE_TRANSITIONS } from "@/api/lib/db/transition-specs";
import {
  releaseInvoiceExpenses,
  releaseInvoiceTimeEntries,
  transition as transitionStatus,
} from "@/api/lib/db/transitions";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import { PG_ERROR } from "@/api/lib/pg-error";
import type { AssertNoExtraFields } from "@/api/lib/projection-totality";

/** Room for a SHA-256 digest in hexadecimal. */
const CONTENT_REVISION_MAX_CHARS = 64;

// Settlement belongs to `lib/billing/invoice-payments`, including zero totals on send.
type TransitionAction = "finalize" | "send" | "void" | "revert_to_draft";

const TRANSITIONS = {
  finalize: {
    from: [INVOICE_STATUS.DRAFT],
    to: INVOICE_STATUS.FINALIZED,
  },
  send: {
    from: [INVOICE_STATUS.FINALIZED],
    to: INVOICE_STATUS.SENT,
  },
  void: {
    from: [INVOICE_STATUS.FINALIZED, INVOICE_STATUS.SENT, INVOICE_STATUS.PAID],
    to: INVOICE_STATUS.VOID,
  },
  revert_to_draft: {
    from: [INVOICE_STATUS.FINALIZED],
    to: INVOICE_STATUS.DRAFT,
  },
} as const satisfies Record<
  TransitionAction,
  { from: InvoiceStatus[]; to: InvoiceStatus }
>;

const transitionInvoiceBodySchema = v.variant("action", [
  v.object({
    action: v.literal("finalize"),
    expectedContentRevision: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(CONTENT_REVISION_MAX_CHARS),
      v.description(
        "The contentRevision of the invoice as it was read (invoices.get) and checked; finalize is refused with invoice_changed when the invoice states anything else by now",
      ),
    ),
  }),
  v.object({ action: v.picklist(["send", "void", "revert_to_draft"]) }),
]);

const invoiceParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
});

type ReleaseCreditedWorkOptions = {
  creditNote: {
    id: SafeId<"invoice">;
    originalInvoiceId: SafeId<"invoice"> | null;
  };
  matterLocks: AcquiredInvoiceMatterLocks;
  /** The entries the running guard locked for this transition. */
  lockedTimeEntryIds: ReadonlySet<SafeId<"timeEntry">>;
  now: Date;
  recordAuditEvent: AuditRecorder;
};

/**
 * Issuing a credit note takes back what its `credited_line` lines credit in
 * full: each original line is released (it stays on the issued document) and
 * the time entries and expenses it billed return to approved and unbilled.
 * Each write is conditional on the work still being billed there, so it is
 * released exactly once.
 */
const releaseCreditedWork = async (
  tx: Transaction,
  {
    creditNote,
    matterLocks,
    lockedTimeEntryIds,
    now,
    recordAuditEvent,
  }: ReleaseCreditedWorkOptions,
): Promise<Result<void, HandlerError>> => {
  const work = await readCreditedWork(tx, creditNote.id);
  if (work.lines.length === 0) {
    return Result.ok(undefined);
  }
  const originalInvoiceId =
    creditNote.originalInvoiceId ??
    panic("A credit note with credited lines has no original");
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
          now,
          recordAuditEvent,
        });
  const releasedExpenses =
    work.expenseIds.length === 0
      ? []
      : await releaseInvoiceExpenses(tx, {
          invoiceId: originalInvoiceId,
          selection: { type: "credited", expenseIds: work.expenseIds },
          now,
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
    metadata: { creditNoteId: creditNote.id },
    changes: { linesReleased: { old: null, new: lineIds } },
  });
  await recordBillingCapCrossingsForMatters(tx, {
    workspaceIds: work.lines.map((line) => line.workspaceId),
    recordAuditEvent,
  });
  return Result.ok(undefined);
};

type ReleaseInvoiceEntriesOptions = {
  matterLocks: AcquiredInvoiceMatterLocks;
  previousStatus: InvoiceStatus;
  now: Date;
  recordAuditEvent: AuditRecorder;
};
const releaseInvoiceEntries = async (
  tx: Transaction,
  {
    matterLocks,
    previousStatus,
    now,
    recordAuditEvent,
  }: ReleaseInvoiceEntriesOptions,
) => {
  const { invoiceId } = matterLocks;
  // The caller retains the successful guard's timer-owner, complete matter
  // and source-row locks; reacquiring them after the invoice would invert order.
  await releaseInvoiceTimeEntries(tx, {
    matterLocks,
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

  // The voided document keeps its lines; releasing them lets the
  // entries they billed go on another invoice.
  await tx
    .update(invoiceLines)
    .set({ releasedAt: now, updatedAt: now })
    .where(
      and(
        eq(invoiceLines.invoiceId, invoiceId),
        isNull(invoiceLines.releasedAt),
      ),
    );

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
    resourceId: invoiceId,
    changes: { status: { old: previousStatus, new: INVOICE_STATUS.VOID } },
  });
};

/** A finalize that reuses an issued number surfaces as a conflict. */
const duplicateInvoiceNumberError = (
  error: HandlerError | SafeDbError,
): HandlerError | null =>
  DatabaseError.is(error) && error.code === PG_ERROR.UNIQUE_VIOLATION
    ? new HandlerError({
        status: 409,
        message: "An invoice with this number already exists",
      })
    : null;

type RefreshDraftInvoiceAmountsOptions = {
  scope: Parameters<typeof lockDraftInvoiceForLines>[1];
  now: Date;
  recordAuditEvent: AuditRecorder;
};

const refreshDraftInvoiceAmounts = async (
  tx: Transaction,
  { scope, now, recordAuditEvent }: RefreshDraftInvoiceAmountsOptions,
) => {
  const draft = await lockDraftInvoiceForLines(tx, scope, recordAuditEvent);
  if (draft.isErr()) {
    return Result.err(draft.error);
  }
  return await recalculateInvoiceTotals(tx, scope, now, recordAuditEvent);
};

type AllocateDefaultInvoiceNumberOptions = Pick<
  typeof invoices.$inferSelect,
  "id" | "documentType" | "sellerProfileId" | "invoiceDate"
>;

const allocateDefaultInvoiceNumber = async (
  tx: Transaction,
  {
    id,
    documentType,
    sellerProfileId,
    invoiceDate,
  }: AllocateDefaultInvoiceNumberOptions,
) => {
  const series = await findDefaultNumberSeries(
    tx,
    documentType,
    sellerProfileId,
  );
  if (!series) {
    // The series was archived after the issue check read it.
    return Result.err(
      invoiceIssueRefusal([
        {
          code: "invoice_number_series_missing",
          ...INVOICE_ISSUE_BLOCKERS.invoice_number_series_missing,
        },
      ]),
    );
  }
  return await allocateNumber(
    tx,
    series.id,
    new Date(`${invoiceDate}T00:00:00Z`),
    id,
  );
};

type InvoiceTransitionProjection = Pick<typeof invoices.$inferSelect, "id">;

type VatRateSource = (
  request: Omit<VatRateRequest, "transport" | "today">,
) => ReturnType<typeof fetchVatExchangeRate>;

/** The finalize request is the boundary that issues authority to reach the official rate source. */
const officialVatRateSource: VatRateSource = async (request) =>
  await fetchVatExchangeRate({
    ...request,
    transport: officialRateTransport(grantThirdPartyOutboundPermit()),
  });

type VatRateInput = {
  country: VatRateCountry;
  currency: string;
  documentType: InvoiceDocumentType;
  invoiceDate: string;
  sellerCountry: string;
  taxableSupplyDate: string | null;
  taxPointDate: string;
  hasVat: true;
};

type ResolvedVatRate = {
  input: VatRateInput;
  rate: VatExchangeRate;
};

const vatRateHandlerError = (error: VatExchangeRateError) => {
  switch (error._tag) {
    case "VatRateCurrencyError":
      return new HandlerError({
        status: 422,
        message: "The invoice currency has no official VAT exchange rate",
        hint: "Use a currency published by the seller's official rate source, then finalize again.",
      });
    case "VatRateNotPublishedError":
      return new HandlerError({
        status: 409,
        message:
          "The official VAT exchange rate for this tax point is not published yet",
        hint: `Finalize once the rate for ${error.availableFrom} is published, or correct the taxable supply date.`,
      });
    case "VatRateMalformedError":
      return new HandlerError({
        code: "upstream_unavailable",
        status: 503,
        message: "The official VAT exchange-rate response could not be read",
        hint: "Retry finalizing later; if the problem continues, use the seller's home VAT currency.",
      });
    case "VatRateUnavailableError":
      return new HandlerError({
        code: "upstream_unavailable",
        status: 503,
        message: "The official VAT exchange-rate service is unavailable",
        hint: "Retry finalizing later; no changes were made to the invoice.",
      });
    default: {
      error satisfies never;
      return panic("Unknown VAT exchange-rate error");
    }
  }
};

type VatRatePreflight = {
  country: string | null;
  currency: string;
  documentType: InvoiceDocumentType;
  invoiceDate: string;
  taxableSupplyDate: string | null;
  statesVat: boolean;
  vatId: string | null;
  finalizedAt: Date | null;
};

const resolveVatRate = async (
  invoice: VatRatePreflight | undefined,
  rateSource: VatRateSource,
): Promise<Result<ResolvedVatRate | null, HandlerError>> => {
  // An issued invoice keeps the rate it was first issued with.
  const unissued = invoice?.finalizedAt === null;
  if (!unissued) {
    return Result.ok(null);
  }
  const conversion = vatConversionOf(invoice);
  if (conversion === null) {
    return Result.ok(null);
  }
  const { country, sellerCountry } = conversion;
  if (invoice.documentType === "credit_note" && !creditNoteIssuable(invoice)) {
    return Result.err(
      new HandlerError({
        status: 409,
        message:
          "Foreign-currency credit notes cannot be finalized because correction exchange-rate rules differ",
        hint: "A credit note matches its original's currency, so correct this invoice outside stella.",
      }),
    );
  }
  const dates = {
    country,
    invoiceDate: invoice.invoiceDate,
    taxableSupplyDate: invoice.taxableSupplyDate,
  };
  const taxPointDate = vatTaxPointDate(dates);
  const rate = await rateSource({
    country,
    currency: invoice.currency,
    referenceDate: vatRateReferenceDate(dates),
  });
  if (rate.isErr()) {
    return Result.err(vatRateHandlerError(rate.error));
  }
  return Result.ok({
    input: {
      country,
      currency: invoice.currency,
      documentType: invoice.documentType,
      invoiceDate: invoice.invoiceDate,
      sellerCountry,
      taxableSupplyDate: invoice.taxableSupplyDate,
      taxPointDate,
      hasVat: true,
    },
    rate: rate.value,
  });
};

type TransitionInvoiceDependencies = { rateSource: VatRateSource };

/**
 * Whether any line carries VAT. The rate decision reads the lines, not the
 * invoice's stored total, which can lag behind them.
 */
const invoiceStatesVat = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
) =>
  (
    await tx
      .select({ id: invoiceLines.id })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.invoiceId, invoiceId),
          ne(invoiceLines.vatAmount, cents(0)),
        ),
      )
      .limit(1)
  ).length > 0;

const storeResolvedVatRate = async (
  tx: Transaction,
  invoiceId: SafeId<"invoice">,
  resolved: ResolvedVatRate,
  set: Partial<typeof invoices.$inferInsert>,
) => {
  const current = await tx
    .select({
      currency: invoices.currency,
      documentType: invoices.documentType,
      invoiceDate: invoices.invoiceDate,
      taxableSupplyDate: invoices.taxableSupplyDate,
      sellerCountry: sellerProfiles.country,
    })
    .from(invoices)
    .leftJoin(sellerProfiles, eq(invoices.sellerProfileId, sellerProfiles.id))
    .where(eq(invoices.id, invoiceId))
    .limit(1);
  const row = current.at(0);
  const input = resolved.input;
  if (
    !row ||
    row.currency !== input.currency ||
    row.documentType !== input.documentType ||
    row.invoiceDate !== input.invoiceDate ||
    row.taxableSupplyDate !== input.taxableSupplyDate ||
    row.sellerCountry !== input.sellerCountry ||
    !(await invoiceStatesVat(tx, invoiceId))
  ) {
    return new HandlerError({
      status: 409,
      message: "The invoice changed while it was being finalized",
      hint: "Review the invoice and finalize again.",
    });
  }
  set.vatExchangeRate = resolved.rate.rate;
  set.vatExchangeRateSource = resolved.rate.source;
  set.vatExchangeRateDate = resolved.rate.effectiveDate;
  set.vatExchangeRateReference = resolved.rate.sourceReference;
  set.vatExchangeRateTaxPoint = input.taxPointDate;
  return null;
};

type UnconvertedVatOptions = {
  /** Whether the invoice was issued before: its content cannot change. */
  issued: boolean;
  sellerProfileId: SafeId<"sellerProfile"> | null;
  organizationId: SafeId<"organization">;
  currency: string;
};

/**
 * Fail closed: a VAT invoice in a currency other than its seller country's VAT
 * currency is never issued without the official rate resolved before the write.
 */
const unconvertedVatError = async (
  tx: Transaction,
  { issued, sellerProfileId, organizationId, currency }: UnconvertedVatOptions,
): Promise<HandlerError | null> => {
  if (sellerProfileId === null) {
    return null;
  }
  const seller = await tx.query.sellerProfiles.findFirst({
    where: {
      id: { eq: sellerProfileId },
      organizationId: { eq: organizationId },
    },
    columns: { country: true, vatId: true },
  });
  if (seller === undefined) {
    return null;
  }
  const { vatCurrency } = INVOICE_COUNTRY_PROFILES[invoiceCountryOf(seller)];
  if (vatCurrency === null || vatCurrency === currency) {
    return null;
  }
  return issued
    ? new HandlerError({
        status: 409,
        message: `This issued invoice states VAT in ${currency} without the official exchange rate to ${vatCurrency}`,
        hint: "Its issued content cannot change: issue a credit note for it and a corrected invoice.",
      })
    : new HandlerError({
        status: 409,
        message: "The invoice's VAT changed while it was being finalized",
        hint: "Finalize again; the official exchange rate is resolved before the invoice is issued.",
      });
};

/**
 * Voiding or reverting an issued invoice waits until nothing still depends on
 * it: no unvoided credit note against it and no unvoided payment on it.
 */
const linkedRecordsRefusal = async (
  tx: Transaction,
  {
    action,
    invoiceId,
    workspaceId,
  }: {
    action: "void" | "revert_to_draft";
    invoiceId: SafeId<"invoice">;
    workspaceId: SafeId<"workspace">;
  },
): Promise<HandlerError | null> => {
  if (await invoiceHasCreditedLines(tx, invoiceId, "full")) {
    return new HandlerError({
      status: 409,
      code: "credit_note_released_work",
      message:
        action === "void"
          ? "A credit note that made credited work billable again cannot be voided"
          : "A credit note that made credited work billable again cannot be reverted to draft",
      hint: "The released work may already be billed again. Bill it on a new invoice instead.",
    });
  }
  if ((await liveDeductedAmount(tx, invoiceId)) > 0) {
    return advanceDeductedError(
      action === "void"
        ? "An advance deducted on a live invoice cannot be voided"
        : "An advance deducted on a live invoice cannot be reverted to draft",
    );
  }
  if (await hasActiveInvoiceCredit(tx, { invoiceId, workspaceId })) {
    return new HandlerError({
      status: 409,
      message:
        "Void linked credit notes before changing their original invoice",
    });
  }
  if (await hasActiveInvoicePayments(tx, invoiceId)) {
    return new HandlerError({
      status: 409,
      message:
        action === "void"
          ? "Void the invoice's payments before voiding the invoice"
          : "Void the invoice's payments before reverting it to draft",
    });
  }
  return null;
};

type ApplyTransitionOptions = {
  action: TransitionAction;
  actorUserId: SafeId<"user">;
  invoiceId: SafeId<"invoice">;
  now: Date;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  /** The content the caller issues; null for an action that issues none. */
  expectedContentRevision: string | null;
  resolvedVatRate: ResolvedVatRate | null;
  transition: (typeof TRANSITIONS)[TransitionAction];
  workspaceId: SafeId<"workspace">;
};

/**
 * Issuing a credit note, or taking it back, changes what is still due on its
 * original, so the original's settled status is decided again.
 */
const settleOriginalOfCredit = async (
  tx: Transaction,
  credit: { documentType: string; originalInvoiceId: SafeId<"invoice"> | null },
  options: ApplyTransitionOptions,
): Promise<Result<unknown, HandlerError>> =>
  credit.documentType !== "credit_note" ||
  credit.originalInvoiceId === null ||
  options.action === "send"
    ? Result.ok(null)
    : await settleCreditedInvoice(tx, {
        scope: {
          invoiceId: credit.originalInvoiceId,
          now: options.now,
          recordAuditEvent: options.recordAuditEvent,
          organizationId: options.organizationId,
          userId: options.actorUserId,
        },
        workspaceId: options.workspaceId,
      });

type IssuableInvoice = NonNullable<
  Awaited<ReturnType<typeof lockInvoiceInStatus>>
>;

/** What an issue records on the invoice; only a cleared invoice has it. */
const issueRecord = (
  clearance: InvoiceIssueClearance,
  existing: Pick<IssuableInvoice, "finalizedAt" | "issuedSellerVatPayer">,
  now: Date,
) => ({
  // Every issue records the seller's VAT status it was checked under. A
  // revert can withdraw an issue that already reached the client (a send
  // in transport), so a later issue adds to the record, never clears it.
  issuedSellerVatPayer: sellerVatPayerAfterIssue({
    firstIssue: existing.finalizedAt === null,
    recorded: existing.issuedSellerVatPayer,
    current: clearance.sellerVatPayer,
  }),
  finalizedAt: existing.finalizedAt ?? now,
});

type InvoiceFields = Partial<
  Omit<typeof invoices.$inferInsert, "id" | "status">
>;

type PrepareIssueOptions = {
  existing: IssuableInvoice;
  matterLocks: InvoiceMatterLocks;
  options: ApplyTransitionOptions;
};

/** The content to issue, once it is what the caller read. */
const readExpectedContent = async (
  tx: Transaction,
  { existing, options }: Pick<PrepareIssueOptions, "existing" | "options">,
): Promise<Result<StatedInvoice, HandlerError>> => {
  if (existing.sellerProfileId !== null) {
    await lockSellerProfileForIssue({
      tx,
      sellerProfileId: existing.sellerProfileId,
      organizationId: options.organizationId,
    });
  }
  const content = await readInvoiceContent(tx, options);
  return content === null ||
    content.revision !== options.expectedContentRevision
    ? Result.err(invoiceContentChanged())
    : Result.ok(content.invoice);
};

/**
 * What finalizing writes with the new status. A first issue completes its
 * lines and totals, and only then is the invoice checked, so every line it is
 * issued with was. Re-finalizing changes status, never the issued content.
 */
const prepareIssue = async (
  tx: Transaction,
  { existing, matterLocks, options }: PrepareIssueOptions,
): Promise<Result<InvoiceFields, HandlerError>> => {
  const read = await readExpectedContent(tx, { existing, options });
  if (read.isErr()) {
    return Result.err(read.error);
  }
  const firstIssue = existing.finalizedAt === null;
  if (firstIssue) {
    const amounts = await refreshDraftInvoiceAmounts(tx, {
      scope: {
        invoiceId: existing.id,
        workspaceId: options.workspaceId,
        organizationId: options.organizationId,
        matterLocks,
      },
      now: options.now,
      recordAuditEvent: options.recordAuditEvent,
    });
    if (amounts.isErr()) {
      return Result.err(amounts.error);
    }
    const readTotals = readInvoiceTotals(read.value);
    if (
      amounts.value.netAmountMinor !== readTotals.netAmountMinor ||
      amounts.value.vatAmountMinor !== readTotals.vatAmountMinor ||
      amounts.value.grossAmountMinor !== readTotals.grossAmountMinor
    ) {
      return Result.err(invoiceContentChanged());
    }
  }
  const clearance = await clearInvoiceForIssue(tx, existing, {
    organizationId: options.organizationId,
    workspaceId: options.workspaceId,
  });
  if (clearance.isErr()) {
    return Result.err(clearance.error);
  }
  const set: InvoiceFields = issueRecord(
    clearance.value,
    existing,
    options.now,
  );
  if (firstIssue && options.resolvedVatRate !== null) {
    const changedError = await storeResolvedVatRate(
      tx,
      existing.id,
      options.resolvedVatRate,
      set,
    );
    if (changedError !== null) {
      return Result.err(changedError);
    }
  }
  // The same predicate as the preflight: any VAT-bearing line, so buckets
  // whose VAT offsets to a zero total still need the rate. An issued
  // invoice keeps the rate it was first issued with.
  if (
    options.resolvedVatRate === null &&
    existing.vatExchangeRate === null &&
    (await invoiceStatesVat(tx, existing.id))
  ) {
    const unconverted = await unconvertedVatError(tx, {
      issued: !firstIssue,
      sellerProfileId: existing.sellerProfileId,
      organizationId: options.organizationId,
      currency: existing.currency,
    });
    if (unconverted !== null) {
      return Result.err(unconverted);
    }
  }
  if (existing.invoiceNumber === null) {
    const number = await allocateDefaultInvoiceNumber(tx, existing);
    if (number.isErr()) {
      return Result.err(number.error);
    }
    set.invoiceNumber = number.value.number;
  }
  return Result.ok(set);
};

/**
 * A credit note's first issue releases the work it credits in full. Later
 * finalizes cannot happen: such a credit note is never reverted to draft.
 */
const releaseWorkOnFirstCredit = async (
  tx: Transaction,
  {
    existing,
    creditedEntryIds,
    matterLocks,
    options,
  }: {
    existing: {
      id: SafeId<"invoice">;
      documentType: string;
      finalizedAt: Date | null;
      originalInvoiceId: SafeId<"invoice"> | null;
    };
    creditedEntryIds: readonly SafeId<"timeEntry">[];
    matterLocks: InvoiceMatterLocks;
    options: ApplyTransitionOptions;
  },
): Promise<Result<void, HandlerError>> => {
  if (
    options.action !== "finalize" ||
    existing.finalizedAt !== null ||
    existing.documentType !== "credit_note"
  ) {
    return Result.ok(undefined);
  }
  if (matterLocks.type !== "acquired") {
    return panic("Credit release requires the running guard's acquired locks");
  }
  return await releaseCreditedWork(tx, {
    creditNote: existing,
    matterLocks,
    lockedTimeEntryIds: new Set(creditedEntryIds),
    now: options.now,
    recordAuditEvent: options.recordAuditEvent,
  });
};

/** The invoice is not in a status the action starts from. */
const transitionUnavailable = (action: TransitionAction) =>
  new HandlerError({
    status: 409,
    code: "invoice_transition_unavailable",
    message: `Cannot ${action} invoice from its current status`,
  });

const applyTransition = async (
  tx: Transaction,
  options: ApplyTransitionOptions,
): Promise<Result<{ id: SafeId<"invoice"> }, HandlerError>> => {
  let matterLocks: InvoiceMatterLocks = { type: "acquire" };
  // A credit note's first issue releases the work it credits in full, so
  // finalize locks those entries with the invoice's own.
  const creditedEntryIds =
    options.action === "finalize"
      ? (await readCreditedWork(tx, options.invoiceId)).timeEntryIds
      : [];
  if (options.action === "void" || options.action === "finalize") {
    const running = await guardRunningTimeEntries({
      tx,
      organizationId: options.organizationId,
      workspaceId: options.workspaceId,
      actorUserId: options.actorUserId,
      selection: {
        type: "invoice",
        invoiceId: options.invoiceId,
        additionalIds: creditedEntryIds,
      },
    });
    if (running.isErr()) {
      return Result.err(running.error);
    }
    matterLocks = running.value;
  }
  const existing = await lockInvoiceInStatus(tx, {
    invoiceId: options.invoiceId,
    workspaceId: options.workspaceId,
    status: options.transition.from,
    matterLocks,
  });
  if (!existing) {
    return Result.err(transitionUnavailable(options.action));
  }
  if (options.action === "void" || options.action === "revert_to_draft") {
    const linked = await linkedRecordsRefusal(tx, {
      action: options.action,
      invoiceId: existing.id,
      workspaceId: options.workspaceId,
    });
    if (linked !== null) {
      return Result.err(linked);
    }
  }
  const moved: InvoiceFields = {
    updatedAt: options.now,
  };
  if (options.action === "send") {
    moved.sentAt = options.now;
  }
  if (options.action === "void") {
    moved.paidAt = null;
  }
  if (options.action === "revert_to_draft") {
    // An issued invoice keeps its content, the stored exchange rate included,
    // so finalizing it again restores the same document.
    moved.finalizedAt = existing.finalizedAt ?? options.now;
  }
  let issued: InvoiceFields = {};
  if (options.action === "finalize") {
    const issue = await prepareIssue(tx, { existing, matterLocks, options });
    if (issue.isErr()) {
      return Result.err(issue.error);
    }
    issued = issue.value;
  }
  const set = { ...moved, ...issued };
  const move = { ...options.transition, set };
  const updated = await transitionStatus({
    tx,
    spec: DATABASE_TRANSITIONS.invoices,
    id: options.invoiceId,
    options: move,
    effectContext: {
      organizationId: options.organizationId,
      actorUserId: options.actorUserId,
      now: options.now,
      recordAuditEvent: options.recordAuditEvent,
    },
    recordTransitionAuditEvent: async (auditTx, row) => {
      if (options.action === "void") {
        if (matterLocks.type !== "acquired") {
          panic("Invoice release requires the running guard's acquired locks");
        }
        await releaseInvoiceEntries(auditTx, {
          matterLocks,
          previousStatus: existing.status,
          now: options.now,
          recordAuditEvent: options.recordAuditEvent,
        });
        await recordBillingCapCrossings(auditTx, {
          workspaceId: options.workspaceId,
          recordAuditEvent: options.recordAuditEvent,
        });
      } else {
        await options.recordAuditEvent(auditTx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.INVOICE,
          resourceId: row.id,
          changes: {
            status: { old: existing.status, new: options.transition.to },
            action: { old: null, new: options.action },
            ...(set.invoiceNumber !== undefined
              ? {
                  invoiceNumber: {
                    old: existing.invoiceNumber,
                    new: set.invoiceNumber,
                  },
                }
              : {}),
          },
        });
      }
    },
  });
  if (updated.type === "stale") {
    return Result.err(transitionUnavailable(options.action));
  }
  const row = updated.row;
  const released = await releaseWorkOnFirstCredit(tx, {
    existing,
    creditedEntryIds,
    matterLocks,
    options,
  });
  if (released.isErr()) {
    return Result.err(released.error);
  }
  const original = await settleOriginalOfCredit(tx, existing, options);
  if (original.isErr()) {
    return Result.err(original.error);
  }
  if (options.action === "send") {
    return (
      await settleSentInvoice(tx, {
        scope: {
          invoiceId: options.invoiceId,
          now: options.now,
          recordAuditEvent: options.recordAuditEvent,
          organizationId: options.organizationId,
          userId: options.actorUserId,
        },
        invoice: existing,
      })
    ).map(() => ({ id: row.id }));
  }
  return Result.ok({ id: row.id });
};

type SendFinalizedInvoiceOptions = Pick<
  ApplyTransitionOptions,
  | "actorUserId"
  | "invoiceId"
  | "now"
  | "organizationId"
  | "recordAuditEvent"
  | "workspaceId"
>;

/**
 * The send transition, for a caller that delivered the invoice itself (an
 * emailed link): finalized to sent, with the same lock and audit.
 */
export const sendFinalizedInvoice = async (
  tx: Transaction,
  options: SendFinalizedInvoiceOptions,
) =>
  await applyTransition(tx, {
    ...options,
    action: "send",
    expectedContentRevision: null,
    resolvedVatRate: null,
    transition: TRANSITIONS.send,
  });

const transitionInvoiceHandler = (rateSource: VatRateSource) =>
  createSafeHandler(
    {
      effect: "write",
      contract: "patch",
      description:
        "Move an invoice through finalize, send, void, or revert_to_draft; " +
        "recording payments that reach its total marks it paid. " +
        "Finalize issues the invoice the caller has read: it takes the contentRevision of " +
        "invoices.get as expectedContentRevision, and is refused with invoice_changed when the " +
        "invoice changed since; read and check it again then, never retry unread. " +
        "Finalize requires a seller profile on the invoice, the particulars the seller " +
        "country's law requires of the seller, the buyer and the invoice (identifiers, " +
        "addresses, register entry, taxable supply date, a reverse-charge buyer's VAT ID, " +
        "a credit note's original), and assigns an omitted number from the document " +
        "type's default series, using the issue date. Otherwise it is refused with 409: " +
        "code is the first blocker, issues[] lists every one by path (party.field) and " +
        "code, and hint names the call that fixes it; invoices.prefill reports the same " +
        "blockers in advance as issueBlockers. Manual numbers " +
        "and numbers kept after reverting to draft are preserved. A credit note must " +
        "reference an eligible original and cannot exceed its total. Issuing a credit note " +
        "makes the work its credited_line lines bill billable again (approved, unbilled); such " +
        "a credit note can then be neither voided nor reverted (credit_note_released_work). Voiding releases " +
        "attached entries; it and reverting are refused while unvoided payments remain. An advance " +
        "a live invoice deducts can be neither voided nor reverted (advance_deducted); voiding the " +
        "final invoice frees its deductions. Finalizing a VAT invoice in a " +
        "currency other than its seller country's VAT currency (EUR for Slovakia, CZK " +
        "for Czechia, PLN for Poland) records the official exchange rate for its tax " +
        "point and states the VAT in that currency; it is refused when the rate cannot " +
        "be resolved.",
      permissions: { invoice: ["update"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      featureAccess: { featureId: "time-billing", type: "required" },
      realtime: invoiceRealtimeUpdates,
      mcp: {
        type: "capability",
        reason: "billing_admin",
        consumesServices: false,
      },
      params: invoiceParamsSchema,
      body: transitionInvoiceBodySchema,
    },
    async function* ({
      safeDb,
      user,
      session,
      workspaceId,
      params,
      body,
      recordAuditEvent,
    }) {
      const transition = TRANSITIONS[body.action];
      const now = new Date();
      let resolvedVatRate: ResolvedVatRate | null = null;
      if (body.action === "finalize") {
        const preflight = yield* Result.await(
          safeDb(async (tx) => {
            const row = (
              await tx
                .select({
                  currency: invoices.currency,
                  documentType: invoices.documentType,
                  invoiceDate: invoices.invoiceDate,
                  taxableSupplyDate: invoices.taxableSupplyDate,
                  country: sellerProfiles.country,
                  vatId: sellerProfiles.vatId,
                  finalizedAt: invoices.finalizedAt,
                })
                .from(invoices)
                .leftJoin(
                  sellerProfiles,
                  eq(invoices.sellerProfileId, sellerProfiles.id),
                )
                .where(
                  and(
                    eq(invoices.id, params.invoiceId),
                    invoiceInMatter(invoices, workspaceId),
                  ),
                )
                .limit(1)
            ).at(0);
            return row === undefined
              ? undefined
              : {
                  ...row,
                  statesVat: await invoiceStatesVat(tx, params.invoiceId),
                };
          }),
        );
        resolvedVatRate = yield* Result.await(
          resolveVatRate(preflight, rateSource),
        );
      }
      const result = await resultTx(
        safeDb,
        async (tx) =>
          await applyTransition(tx, {
            action: body.action,
            actorUserId: user.id,
            expectedContentRevision:
              body.action === "finalize" ? body.expectedContentRevision : null,
            invoiceId: params.invoiceId,
            now,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            resolvedVatRate,
            transition,
            workspaceId,
          }),
      );
      const conflict = result.isErr()
        ? duplicateInvoiceNumberError(result.error)
        : null;
      if (conflict !== null) {
        return Result.err(conflict);
      }
      const transitioned = yield* result;
      return Result.ok(
        transitioned satisfies AssertNoExtraFields<
          typeof transitioned,
          InvoiceTransitionProjection
        >,
      );
    },
  );

export const createTransitionInvoice = ({
  rateSource = officialVatRateSource,
}: Partial<TransitionInvoiceDependencies> = {}) =>
  transitionInvoiceHandler(rateSource);

const transitionInvoice = createTransitionInvoice();

export default transitionInvoice;
