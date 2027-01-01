import { panic, Result } from "better-result";
import { and, eq, isNull, ne } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_ISSUE_BLOCKERS } from "@stll/api-contract/billing";
import {
  INVOICE_COUNTRY_PROFILES,
  invoiceCountryOf,
  type InvoiceDocumentType,
  normalizeIban,
  sellerVatPayerAfterIssue,
  type VatRateCountry,
  vatRateReferenceDate,
  vatTaxPointDate,
} from "@stll/invoicing";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";

import type { Transaction } from "@/api/db/root";
import { resultTx } from "@/api/db/safe-db";
import {
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  sellerProfiles,
  settlementAccounts,
} from "@/api/db/schema";
import type { InvoiceStatus } from "@/api/db/schema";
import { invoiceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { recordBillingCapCrossings } from "@/api/lib/billing/arrangements";
import { firstIssueSellerRefusal } from "@/api/lib/billing/credit-note-seller";
import {
  advanceDeductedError,
  liveDeductedAmount,
} from "@/api/lib/billing/invoice-advance-deductions";
import {
  creditNoteReplacedRefusal,
  mixedCreditNoteRefusal,
  replacementIssueRefusal,
} from "@/api/lib/billing/invoice-correction-order";
import {
  LIVE_REPLACEMENT_STEP,
  readCreditNoteEntryIds,
  readFinalCreditNotes,
  readLiveReplacement,
  readReplacedEntryIds,
  releaseCreditedWork,
  releaseReplacedWork,
} from "@/api/lib/billing/invoice-credit-release";
import { hasActiveInvoiceCredit } from "@/api/lib/billing/invoice-document-type";
import {
  invoiceIssueRefusal,
  readInvoiceIssueBlockers,
} from "@/api/lib/billing/invoice-issue-readiness";
import {
  lockDraftInvoiceForLines,
  recalculateInvoiceTotals,
} from "@/api/lib/billing/invoice-lines";
import {
  invoiceNumberConflict,
  invoiceNumberTaken,
  readTakenInvoiceNumbers,
} from "@/api/lib/billing/invoice-number";
import {
  paymentInstructionPaused,
  paymentInstructionRefusal,
  paymentInstructionRequest,
  paymentInstructionWritesEnabled,
  supportsPaymentInstruction,
} from "@/api/lib/billing/invoice-payment-instruction";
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
import {
  resolveDraftSettlementAccount,
  SETTLEMENT_ACCOUNT_COORDINATE_COLUMNS,
  snapshotFromSettlementAccount,
} from "@/api/lib/billing/settlement-accounts";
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
import { lockInvoiceInStatus } from "@/api/lib/db/aggregate-lock";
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
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";
import {
  assertUnchangedSince,
  optionalExpectedUpdatedAtSchema,
} from "@/api/lib/optimistic-concurrency";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { AssertNoExtraFields } from "@/api/lib/projection-totality";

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

const transitionInvoiceBodySchema = v.object({
  action: v.picklist([
    "finalize",
    "finalize_with_payment_instruction",
    "send",
    "void",
    "revert_to_draft",
  ]),
  expectedUpdatedAt: optionalExpectedUpdatedAtSchema,
  confirmPaymentInstruction: v.optional(paymentInstructionRequest),
});

const invoiceParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
});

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
    recordAuditEvent,
  });

  await releaseInvoiceExpenses(tx, {
    invoiceId,
    selection: { type: "invoice" },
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

type TypedNumberCandidate = Pick<
  typeof invoices.$inferSelect,
  "documentType" | "invoiceNumber" | "sellerProfileId"
>;

/**
 * A number typed on a draft that the seller already used. Runs after the issue
 * check locked the seller, so no other issue takes the number meanwhile.
 */
const typedNumberRefusal = async (
  tx: Transaction,
  { documentType, invoiceNumber, sellerProfileId }: TypedNumberCandidate,
): Promise<HandlerError | null> => {
  if (invoiceNumber === null || sellerProfileId === null) {
    return null;
  }
  const taken = await readTakenInvoiceNumbers(tx, {
    sellerProfileId,
    documentType,
    numbers: [invoiceNumber],
  });
  return taken.has(invoiceNumber) ? invoiceNumberTaken(invoiceNumber) : null;
};

type RefreshDraftInvoiceAmountsOptions = {
  scope: Parameters<typeof lockDraftInvoiceForLines>[1];
  recordAuditEvent: AuditRecorder;
};

const refreshDraftInvoiceAmounts = async (
  tx: Transaction,
  { scope, recordAuditEvent }: RefreshDraftInvoiceAmountsOptions,
) => {
  const draft = await lockDraftInvoiceForLines(tx, scope, recordAuditEvent);
  if (draft.isErr()) {
    return Result.err(draft.error);
  }
  return await recalculateInvoiceTotals(tx, scope, recordAuditEvent);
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
    {
      id,
      sellerProfileId,
    },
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
    originalInvoiceId,
    workspaceId,
  }: {
    action: "void" | "revert_to_draft";
    invoiceId: SafeId<"invoice">;
    originalInvoiceId: SafeId<"invoice"> | null;
    workspaceId: SafeId<"workspace">;
  },
): Promise<HandlerError | null> => {
  if ((await readFinalCreditNotes(tx, [invoiceId])).has(invoiceId)) {
    return new HandlerError({
      status: 409,
      code: "credit_note_released_work",
      message:
        action === "void"
          ? "A credit note that credits whole lines, or whose work is billable again, cannot be voided"
          : "A credit note that credits whole lines, or whose work is billable again, cannot be reverted to draft",
      hint: "Bill the credited work on a new invoice instead. While an invoice replaces the original, the work is billable again once that invoice is deleted or voided.",
    });
  }
  const replaced = await creditNoteReplacedRefusal(tx, {
    action,
    originalInvoiceId,
  });
  if (replaced !== null) {
    return replaced;
  }
  const replacement = await readLiveReplacement(tx, invoiceId);
  if (replacement !== null) {
    return new HandlerError({
      status: 409,
      code: "invoice_replacement_live",
      message:
        action === "void"
          ? `Invoice ${replacement} replaces this one, so it cannot be voided`
          : `Invoice ${replacement} replaces this one, so it cannot be reverted to draft`,
      hint: LIVE_REPLACEMENT_STEP,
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
  /** The `updatedAt` the caller read; undefined when it read none. */
  expectedUpdatedAt: string | null | undefined;
  confirmPaymentInstruction?:
    v.InferOutput<typeof paymentInstructionRequest> | undefined;
  invoiceId: SafeId<"invoice">;
  now: Date;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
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

type PrepareFirstIssueOptions = {
  existing: Pick<
    NonNullable<Awaited<ReturnType<typeof lockInvoiceInStatus>>>,
    "documentType" | "id" | "invoiceNumber" | "sellerProfileId"
  >;
  matterLocks: InvoiceMatterLocks;
  options: ApplyTransitionOptions;
  set: Partial<typeof invoices.$inferInsert>;
};

/**
 * What an invoice is first issued with: a typed number its seller did not use
 * yet, the official VAT rate resolved before the write, and totals recomputed
 * from its lines.
 */
const prepareFirstIssue = async (
  tx: Transaction,
  { existing, matterLocks, options, set }: PrepareFirstIssueOptions,
) => {
  const taken = await typedNumberRefusal(tx, existing);
  if (taken !== null) {
    return Result.err(taken);
  }
  if (options.resolvedVatRate !== null) {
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
  return await refreshDraftInvoiceAmounts(tx, {
    scope: {
      invoiceId: existing.id,
      workspaceId: options.workspaceId,
      organizationId: options.organizationId,
      matterLocks,
    },
    recordAuditEvent: options.recordAuditEvent,
  });
};

/** What an invoice's place in a correction refuses before its first issue. */
const correctionIssueRefusal = async (
  tx: Transaction,
  existing: Pick<
    typeof invoices.$inferSelect,
    | "id"
    | "documentType"
    | "finalizedAt"
    | "correctsInvoiceId"
    | "originalInvoiceId"
    | "sellerProfileId"
  >,
  workspaceId: SafeId<"workspace">,
) =>
  (await replacementIssueRefusal(tx, existing, workspaceId)) ??
  (await mixedCreditNoteRefusal(tx, existing)) ??
  (await firstIssueSellerRefusal(tx, existing, workspaceId));

/**
 * Entries billed on another invoice that this transition may release, which
 * the running guard locks with the invoice's own: issuing a credit note
 * releases what it credits in full, voiding a replacement what nothing else
 * charges any more.
 */
const otherReleasedEntryIds = async (
  tx: Transaction,
  { action, invoiceId }: ApplyTransitionOptions,
): Promise<SafeId<"timeEntry">[]> => {
  switch (action) {
    case "finalize":
      return await readCreditNoteEntryIds(tx, invoiceId);
    case "void":
      return await readReplacedEntryIds(tx, invoiceId);
    case "send":
    case "revert_to_draft":
      return [];
    default:
      action satisfies never;
      return panic("Unknown invoice transition");
  }
};

/**
 * Releases work billed on another invoice. For a credit note only the first
 * issue does: one that credits whole lines is never reverted to draft.
 */
const releaseOtherWork = async (
  tx: Transaction,
  {
    existing,
    otherEntryIds,
    matterLocks,
    options,
  }: {
    existing: NonNullable<Awaited<ReturnType<typeof lockInvoiceInStatus>>>;
    otherEntryIds: readonly SafeId<"timeEntry">[];
    matterLocks: InvoiceMatterLocks;
    options: ApplyTransitionOptions;
  },
): Promise<Result<void, HandlerError>> => {
  const issuesCredit =
    options.action === "finalize" &&
    existing.finalizedAt === null &&
    existing.documentType === "credit_note";
  const voidsReplacement =
    options.action === "void" && existing.correctsInvoiceId !== null;
  if (!issuesCredit && !voidsReplacement) {
    return Result.ok(undefined);
  }
  if (matterLocks.type !== "acquired") {
    return panic("Work release requires the running guard's acquired locks");
  }
  const scope = {
    matterLocks,
    lockedTimeEntryIds: new Set(otherEntryIds),
    now: options.now,
    recordAuditEvent: options.recordAuditEvent,
  };
  return issuesCredit
    ? await releaseCreditedWork(tx, { ...scope, creditNote: existing })
    : await releaseReplacedWork(tx, {
        ...scope,
        replacement: existing,
        workspaceId: options.workspaceId,
      });
};

/** The invoice is not in a status the action starts from. */
const transitionUnavailable = (action: TransitionAction) =>
  new HandlerError({
    status: 409,
    code: "invoice_transition_unavailable",
    message: `Cannot ${action} invoice from its current status`,
  });

const reviewInvoiceIssue = async (
  tx: Transaction,
  {
    existing,
    options,
  }: {
    existing: NonNullable<Awaited<ReturnType<typeof lockInvoiceInStatus>>>;
    options: ApplyTransitionOptions;
  },
) => {
  if (
    existing.paymentInstruction !==
      (options.confirmPaymentInstruction?.method ?? null) ||
    (existing.paymentInstruction !== null && !options.expectedUpdatedAt)
  ) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "invoice_payment_instruction_confirmation_required",
        message: "Review the payment instructions before issuing this invoice.",
        hint: "Read invoices.get again and confirm the shown method and XML limitation with the invoice version.",
      }),
    );
  }
  if (
    existing.paymentInstruction !== null &&
    !paymentInstructionWritesEnabled()
  ) {
    return Result.err(paymentInstructionPaused());
  }
  const early = await correctionIssueRefusal(tx, existing, options.workspaceId);
  if (early !== null) {
    return Result.err(early);
  }
  const issue = await readInvoiceIssueBlockers(tx, existing, {
    organizationId: options.organizationId,
    workspaceId: options.workspaceId,
  });
  if (
    existing.paymentInstruction !== null &&
    existing.finalizedAt === null &&
    (existing.workspaceId === null ||
      existing.documentType !== "invoice" ||
      !supportsPaymentInstruction({
        currency: existing.currency,
        buyerCountry: existing.buyerCountry,
        sellerCountry: issue.sellerCountry,
      }))
  ) {
    return Result.err(paymentInstructionRefusal());
  }
  const [blocker, ...blockers] = issue.blockers;
  if (blocker !== undefined) {
    return Result.err(invoiceIssueRefusal([blocker, ...blockers]));
  }
  return Result.ok(issue);
};
const snapshotInvoiceSettlement = async (
  tx: Transaction,
  {
    existing: {
      sellerProfileId,
      settlementAccountId,
      currency,
      documentType,
      paymentInstruction,
    },
    options: { organizationId, now },
    set,
  }: {
    existing: {
      sellerProfileId: SafeId<"sellerProfile"> | null;
      settlementAccountId: SafeId<"settlementAccount"> | null;
      currency: string;
      documentType: InvoiceDocumentType;
      paymentInstruction: string | null;
    };
    options: {
      organizationId: SafeId<"organization">;
      now: Date;
    };
    set: Partial<Omit<typeof invoices.$inferInsert, "id" | "status">>;
  },
): Promise<Result<void, HandlerError>> => {
  set.settlementSnapshottedAt = now;
  if (sellerProfileId === null) {
    return Result.ok(undefined);
  }
  if (settlementAccountId !== null) {
    const [selected] = await tx
      .select(SETTLEMENT_ACCOUNT_COORDINATE_COLUMNS)
      .from(settlementAccounts)
      .where(
        and(
          eq(settlementAccounts.id, settlementAccountId),
          eq(settlementAccounts.organizationId, organizationId),
          eq(settlementAccounts.sellerProfileId, sellerProfileId),
          isNull(settlementAccounts.archivedAt),
        ),
      )
      .limit(1);
    if (!selected) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "settlement_account_not_found",
          message: "The selected settlement account is archived or unavailable",
          hint: "Select an active settlement account matching the invoice currency before finalizing.",
        }),
      );
    }
    if (selected.currency !== currency) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "settlement_account_currency_mismatch",
          message: `The selected settlement account currency (${selected.currency}) does not match the invoice currency (${currency})`,
          hint: "Select a settlement account in the invoice currency or clear the selection.",
        }),
      );
    }
    const snap = snapshotFromSettlementAccount(selected);
    set.settlementAccountId = selected.id;
    set.settlementScheme = snap.settlementScheme;
    set.settlementIban = snap.settlementIban;
    set.settlementBic = snap.settlementBic;
    set.settlementAccountNumber = snap.settlementAccountNumber;
    set.settlementSortCode = snap.settlementSortCode;
    set.settlementRoutingNumber = snap.settlementRoutingNumber;
    set.settlementAccountType = snap.settlementAccountType;
    set.settlementBankName = snap.settlementBankName;
    return Result.ok(undefined);
  }

  const account = await resolveDraftSettlementAccount(tx, {
    organizationId,
    sellerProfileId,
    settlementAccountId: null,
    currency,
  });
  if (account !== null) {
    const snap = snapshotFromSettlementAccount(account);
    set.settlementAccountId = account.id;
    set.settlementScheme = snap.settlementScheme;
    set.settlementIban = snap.settlementIban;
    set.settlementBic = snap.settlementBic;
    set.settlementAccountNumber = snap.settlementAccountNumber;
    set.settlementSortCode = snap.settlementSortCode;
    set.settlementRoutingNumber = snap.settlementRoutingNumber;
    set.settlementAccountType = snap.settlementAccountType;
    set.settlementBankName = snap.settlementBankName;
    return Result.ok(undefined);
  }

  if (documentType === "credit_note" || paymentInstruction !== null) {
    return Result.ok(undefined);
  }

  const [anyActiveAccount] = await tx
    .select({ id: settlementAccounts.id })
    .from(settlementAccounts)
    .where(
      and(
        eq(settlementAccounts.organizationId, organizationId),
        eq(settlementAccounts.sellerProfileId, sellerProfileId),
        isNull(settlementAccounts.archivedAt),
      ),
    )
    .limit(1);
  if (anyActiveAccount !== undefined) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: "settlement_account_not_found",
        message: `No default settlement account is configured for ${currency}`,
        hint: `Add a default ${currency} settlement account in seller profile settings or select one on the draft before finalizing.`,
      }),
    );
  }

  // Legacy seller profile with no settlement_accounts rows yet: snapshot any
  // stored IBAN or domestic account number so bank details are not lost.
  const [legacySeller] = await tx
    .select({
      iban: sellerProfiles.iban,
      bic: sellerProfiles.bic,
      accountNumber: sellerProfiles.accountNumber,
    })
    .from(sellerProfiles)
    .where(
      and(
        eq(sellerProfiles.id, sellerProfileId),
        eq(sellerProfiles.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (legacySeller) {
    const normalizedIban = legacySeller.iban
      ? normalizeIban(legacySeller.iban)
      : null;
    const accountNumber = legacySeller.accountNumber?.trim() || null;
    const bic = legacySeller.bic?.trim().toUpperCase() || null;
    if (normalizedIban !== null) {
      set.settlementScheme = "iban";
      set.settlementIban = normalizedIban;
      set.settlementBic = bic;
      set.settlementAccountNumber = accountNumber;
    } else if (accountNumber !== null) {
      set.settlementScheme = null;
      set.settlementBic = bic;
      set.settlementAccountNumber = accountNumber;
    }
  }
  return Result.ok(undefined);
};

const applyTransition = async (
  tx: Transaction,
  options: ApplyTransitionOptions,
): Promise<Result<{ id: SafeId<"invoice"> }, HandlerError>> => {
  let matterLocks: InvoiceMatterLocks = { type: "acquire" };
  const otherEntryIds = await otherReleasedEntryIds(tx, options);
  if (options.action === "void" || options.action === "finalize") {
    const running = await guardRunningTimeEntries({
      tx,
      organizationId: options.organizationId,
      workspaceId: options.workspaceId,
      actorUserId: options.actorUserId,
      selection: {
        type: "invoice",
        invoiceId: options.invoiceId,
        additionalIds: otherEntryIds,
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
  const conflict = assertUnchangedSince({
    storedUpdatedAt: existing.updatedAt,
    expectedUpdatedAt: options.expectedUpdatedAt,
    resource: "Invoice",
  });
  if (conflict !== null) {
    return Result.err(conflict);
  }
  if (options.action === "void" || options.action === "revert_to_draft") {
    const linked = await linkedRecordsRefusal(tx, {
      action: options.action,
      invoiceId: existing.id,
      originalInvoiceId: existing.originalInvoiceId,
      workspaceId: options.workspaceId,
    });
    if (linked !== null) {
      return Result.err(linked);
    }
  }
  const set: Partial<Omit<typeof invoices.$inferInsert, "id" | "status">> = {};
  if (options.action === "send") {
    set.sentAt = options.now;
  }
  if (options.action === "void") {
    set.paidAt = null;
  }
  if (options.action === "revert_to_draft") {
    // An issued invoice keeps its content, the stored exchange rate included,
    // so finalizing it again restores the same document.
    set.finalizedAt = existing.finalizedAt ?? options.now;
  }
  if (options.action === "finalize") {
    const reviewed = await reviewInvoiceIssue(tx, { existing, options });
    if (reviewed.isErr()) {
      return Result.err(reviewed.error);
    }
    const issue = reviewed.value;
    // Every issue records the seller's VAT status it was checked under. A
    // revert can withdraw an issue that already reached the client (a send
    // in transport), so a later issue adds to the record, never clears it.
    set.issuedSellerVatPayer = sellerVatPayerAfterIssue({
      firstIssue: existing.finalizedAt === null,
      recorded: existing.issuedSellerVatPayer,
      current: issue.sellerVatPayer,
    });
    // Re-finalizing changes status, never the previously issued content.
    if (existing.finalizedAt === null) {
      const prepared = await prepareFirstIssue(tx, {
        existing,
        matterLocks,
        options,
        set,
      });
      if (prepared.isErr()) {
        return Result.err(prepared.error);
      }
      const snapshotted = await snapshotInvoiceSettlement(tx, {
        existing,
        options,
        set,
      });
      if (snapshotted.isErr()) {
        return Result.err(snapshotted.error);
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
        issued: existing.finalizedAt !== null,
        sellerProfileId: existing.sellerProfileId,
        organizationId: options.organizationId,
        currency: existing.currency,
      });
      if (unconverted !== null) {
        return Result.err(unconverted);
      }
    }
    set.finalizedAt = existing.finalizedAt ?? options.now;
    if (existing.invoiceNumber === null) {
      const number = await allocateDefaultInvoiceNumber(tx, existing);
      if (number.isErr()) {
        return Result.err(number.error);
      }
      set.invoiceNumber = number.value.number;
    }
  }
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
  const released = await releaseOtherWork(tx, {
    existing,
    otherEntryIds,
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
    expectedUpdatedAt: undefined,
    resolvedVatRate: null,
    transition: TRANSITIONS.send,
  });

const transitionInvoiceHandler = (rateSource: VatRateSource) =>
  createSafeHandler(
    {
      effect: "write",
      contract: "patch",
      description:
        "For a draft with paymentInstruction, use finalize_with_payment_instruction and supply the reviewed expectedUpdatedAt and confirmPaymentInstruction with the same method and xml set to unavailable to acknowledge that some XML formats cannot preserve the payment method or reference. " +
        "Move an invoice through finalize, send, void, or revert_to_draft; " +
        "recording payments that reach its total marks it paid. " +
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
        "makes the work its credited_line lines bill billable again (approved, unbilled), or, while " +
        "an invoice replaces the original, once that one is deleted or voided; such a credit note " +
        "can be neither voided nor reverted (credit_note_released_work), nor can an invoice " +
        "that a live one replaces (invoice_replacement_live). After invoices.corrections.create, " +
        "finalize the credit note first: the replacement is refused with correction_credit_note_first " +
        "until issued credit notes credit its original in full or the original is voided; until then " +
        "one with a credited_line may not also carry lines written by hand (credit_note_lines_mixed), and " +
        "at no time lines with VAT the original does not state. Once " +
        "the replacement was issued the credit note can be neither voided nor reverted " +
        "(credit_note_replacement_issued) until the replacement is voided. Voiding releases " +
        "attached entries; for a replacement, invoices.get workOnRemoval says what happens to the work " +
        "billed on the invoice it corrects; voiding and reverting are refused while unvoided payments remain. An advance " +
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
      memberRole,
      recordAuditEvent,
    }) {
      if (
        body.confirmPaymentInstruction &&
        !hasMemberPermission(memberRole, BILLING_MATTER_READ_PERMISSION)
      ) {
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      }
      const instructed = body.action === "finalize_with_payment_instruction";
      if (instructed !== (body.confirmPaymentInstruction !== undefined)) {
        return Result.err(
          new HandlerError({
            status: 400,
            code: "invoice_payment_instruction_confirmation_required",
            message:
              "Use finalize_with_payment_instruction with an explicit payment instruction.",
          }),
        );
      }
      const action =
        body.action === "finalize_with_payment_instruction"
          ? "finalize"
          : body.action;
      const transition = TRANSITIONS[action];
      const now = new Date();
      let resolvedVatRate: ResolvedVatRate | null = null;
      if (action === "finalize") {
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
                  originalInvoiceId: invoices.originalInvoiceId,
                  sellerProfileId: invoices.sellerProfileId,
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
            // The rate follows the seller's country: none is refused or fetched
            // for a wrong seller, which the transition itself refuses.
            return row === undefined ||
              (await firstIssueSellerRefusal(tx, row, workspaceId)) !== null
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
            action,
            actorUserId: user.id,
            expectedUpdatedAt: body.expectedUpdatedAt,
            confirmPaymentInstruction: body.confirmPaymentInstruction,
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
        ? invoiceNumberConflict(result.error)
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
